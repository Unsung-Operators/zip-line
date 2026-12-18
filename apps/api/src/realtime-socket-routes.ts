import { signSocketGrant } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { runAsTenant } from "@rakazo/db";
import type { Hono } from "hono";
import type { isTrustedOrigin } from "./auth/trusted-origins.js";
import { crossSiteCookieGet } from "./http/rpc-route.js";

const CONNECT_TTL_SECONDS = 60;
const TOPIC_TTL_SECONDS = 300;

type TopicActor = Pick<Actor, "spaceId" | "userId">;

/**
 * Whether the member may listen to a realtime topic. Unknown topics are refused, so a new
 * topic kind is not reachable over the socket until it is listed here.
 */
export async function memberMayListen(
  prisma: Pick<PrismaClient, "thread">,
  actor: TopicActor,
  topic: string,
): Promise<boolean> {
  const separator = topic.indexOf(":");
  const kind = topic.slice(0, separator);
  const id = topic.slice(separator + 1);
  if (separator < 1 || id === "") return false;
  if (kind === "chat-alerts" || kind === "roster-user") return id === actor.userId;
  if (kind === "roster-space" || kind === "space-changes") return id === actor.spaceId;
  if (kind === "thread") {
    const thread = await prisma.thread.findFirst({
      where: { id, spaceId: actor.spaceId },
      select: { memberUserId: true },
    });
    return Boolean(thread && (thread.memberUserId == null || thread.memberUserId === actor.userId));
  }
  return false;
}

/**
 * `POST /api/realtime/ticket`: a signed-in member's WebSocket credentials. With no body it
 * returns a one-minute connect ticket; with `{ topic }` it checks the member may read that topic
 * and returns a five-minute grant for it. The socket Lambda verifies both with the shared
 * `REALTIME_WS_SECRET` and never reads the session store. With no secret set the route does not
 * exist, so the default deployment is unchanged.
 */
export function mountRealtimeSocketRoutes(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    secret: string | undefined;
    sessionActor: (request: Request) => Promise<Actor | null>;
    env: Parameters<typeof isTrustedOrigin>[1];
  },
): void {
  const { secret } = deps;
  if (!secret) return;
  app.post("/api/realtime/ticket", async (c) => {
    const headers = { "cache-control": "no-store" };
    if (crossSiteCookieGet(c.req.raw, deps.env)) return c.text("Forbidden", 403, headers);
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.text("Unauthorized", 401, headers);
    const body = (await c.req.json().catch(() => ({}))) as { topic?: unknown };
    if (body.topic === undefined) {
      const ticket = signSocketGrant(
        secret,
        { kind: "connect", userId: actor.userId },
        CONNECT_TTL_SECONDS,
      );
      return c.json({ ticket }, 200, headers);
    }
    if (typeof body.topic !== "string") return c.json({ error: "Invalid topic" }, 400, headers);
    const topic = body.topic;
    const allowed = await runAsTenant(actor, () => memberMayListen(deps.prisma, actor, topic));
    if (!allowed) return c.json({ error: "Forbidden" }, 403, headers);
    const grant = signSocketGrant(
      secret,
      { kind: "topic", userId: actor.userId, topic },
      TOPIC_TTL_SECONDS,
    );
    return c.json({ grant }, 200, headers);
  });
}
