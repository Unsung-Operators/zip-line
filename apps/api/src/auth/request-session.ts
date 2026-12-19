import type { Auth } from "@rakazo/auth";
import type { SpaceDirectoryStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { IsolationError, requireMembershipStatus, SpacePausedError, spacePaused } from "@rakazo/db";
import { enrichLogContext, warnExpectedFailure } from "@rakazo/logging";
import type { Hono, MiddlewareHandler } from "hono";

export function preventSessionResponseCaching(app: Hono) {
  for (const path of ["/api/auth/*", "/rpc/*"]) {
    app.use(path, async (c, next) => {
      await next();
      c.header("cache-control", "no-store");
    });
  }
}

/**
 * No membership is no actor, which the RPC layer answers as 401. A database
 * failure, including the deployment-settings lookup, must stay a server error
 * so a blip does not look like a rejected session.
 */
export async function actorFromMembership<T>(membership: Promise<T>): Promise<T | null> {
  try {
    return await membership;
  } catch (error) {
    if (error instanceof IsolationError) return null;
    throw error;
  }
}

/** `requireMembershipStatus` for spaces kept in the DynamoDB directory. */
export async function directoryMembership(
  directory: SpaceDirectoryStore,
  user: { id: string; email: string },
  spaceId: string | null | undefined,
  session: { id: string; activeOrganizationId?: string | null },
) {
  const opened =
    (!spaceId &&
      session.activeOrganizationId &&
      (await directory.open({ userId: user.id, organizationId: session.activeOrganizationId }))) ||
    (await directory.open({ userId: user.id, spaceId }));
  if (!opened) throw new IsolationError("No personal space");
  return {
    actor: {
      userId: user.id,
      spaceId: opened.spaceId,
      email: user.email,
      isDeploymentOwner: false,
    },
    spacePaused: opened.paused,
  };
}

/** Who sent a request: its session, and the member it acts as in the Space it names. */
export function requestSessions({
  auth,
  prisma,
  directory,
}: {
  auth: Auth;
  prisma: PrismaClient;
  /** Set when spaces live on DynamoDB; unset reads them from PostgreSQL. */
  directory?: SpaceDirectoryStore;
}) {
  // Reading a session here can renew it. The browser must get the renewed cookie too,
  // or it keeps the one from sign-in and is signed out when that one expires.
  const renewedSessionCookies = new WeakMap<Request, string[]>();
  const readSession = async (request: Request, disableRefresh = false) => {
    const { headers, response } = await auth.api.getSession({
      headers: request.headers,
      returnHeaders: true,
      query: { disableRefresh },
    });
    // A native client signs in with a bearer token and keeps no cookie.
    const incomingCookieNames = new Set(
      (request.headers.get("cookie") ?? "").split(";").map((cookie) => cookie.trim().split("=")[0]),
    );
    const cookies = headers
      .getSetCookie()
      .filter((cookie) => incomingCookieNames.has(cookie.split("=")[0]));
    if (cookies.length > 0) renewedSessionCookies.set(request, cookies);
    return response;
  };
  const sendRenewedCookies: MiddlewareHandler = async (c, next) => {
    const request = c.req.raw;
    await next();
    for (const cookie of renewedSessionCookies.get(request) ??
      renewedSessionCookies.get(c.req.raw) ??
      []) {
      c.header("set-cookie", cookie, { append: true });
    }
  };
  const requestSession = async (
    request: Request,
    disableRefresh = false,
    spaceId = request.headers.get("x-rakazo-space-id"),
  ) => {
    // The bearer plugin turns a signed `Authorization: Bearer` into the session cookie.
    const session = await readSession(request, disableRefresh);
    if (!session?.user) return null;
    const membership = await actorFromMembership(
      directory
        ? directoryMembership(directory, session.user, spaceId, session.session)
        : requireMembershipStatus(prisma, session.user, spaceId, session.session),
    );
    const rawLabs = (session.user as { labs?: unknown }).labs;
    const userLabs = Array.isArray(rawLabs) ? (rawLabs as string[]) : undefined;
    return (
      membership && {
        actor: membership.actor,
        sessionId: session.session.id,
        spacePaused: membership.spacePaused,
        userLabs,
      }
    );
  };
  /**
   * The signed-in member, added to the request's log context; null answers 401. A request the
   * browser makes itself carries no Space header, so its route may name the Space instead. A
   * paused Space answers 403, as its RPC procedures do.
   */
  const sessionActor = async (request: Request, spaceId?: string | null) => {
    const resolved = await requestSession(request, false, spaceId ?? undefined);
    const actor = resolved?.actor ?? null;
    if (actor) enrichLogContext({ "user.id": actor.userId, "space.id": actor.spaceId });
    if (
      actor &&
      (resolved?.spacePaused === true ||
        (resolved?.spacePaused === undefined && (await spacePaused(prisma, actor.spaceId))))
    ) {
      const refusal = new SpacePausedError();
      warnExpectedFailure("session refused: space paused", refusal);
      throw refusal;
    }
    return actor;
  };
  return { readSession, sendRenewedCookies, requestSession, sessionActor };
}
