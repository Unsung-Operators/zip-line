import type { Actor } from "@rakazo/contracts";
import { deploymentRunSize, normalizeRunSize, offeredRunSizes } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { memberMayListenToThread, runAsTenant, setBotRunSize, setThreadRunSize } from "@rakazo/db";
import type { Context, Hono } from "hono";
import type { isTrustedOrigin } from "../auth/trusted-origins.js";
import { crossSiteCookieGet } from "../http/rpc-route.js";

const NO_STORE = { "cache-control": "no-store" };

/**
 * Run size settings for the Lambda executor (S3, #14); the routes exist only with
 * `RUN_EXECUTOR=lambda`, so clients hide the setting by the 404.
 *
 * - `GET /api/run-size`: the offered sizes and the deployment default.
 * - `PUT /api/bots/:botId/run-size` and `PUT /api/threads/:threadId/run-size` with
 *   `{ size: "2gb" | null }`: set the size, or clear it to follow the next level up.
 */
export function mountRunSizeRoutes(
  app: Hono,
  deps: {
    prisma: PrismaClient;
    enabled: boolean;
    sizeEnv: Record<string, string | undefined>;
    sessionActor: (request: Request) => Promise<Actor | null>;
    env: Parameters<typeof isTrustedOrigin>[1];
  },
): void {
  if (!deps.enabled) return;
  const signedIn = async (c: Context): Promise<Actor | Response> => {
    if (crossSiteCookieGet(c.req.raw, deps.env)) return c.text("Forbidden", 403, NO_STORE);
    return (await deps.sessionActor(c.req.raw)) ?? c.text("Unauthorized", 401, NO_STORE);
  };
  const chosenSize = async (c: Context): Promise<string | null | Response> => {
    const body = (await c.req.json().catch(() => ({}))) as { size?: unknown };
    if (body.size === null) return null;
    const size = typeof body.size === "string" ? normalizeRunSize(body.size) : null;
    if (!size || !offeredRunSizes(deps.sizeEnv).includes(size)) {
      return c.json({ error: "Unsupported run size" }, 400, NO_STORE);
    }
    return size;
  };

  app.get("/api/run-size", async (c) => {
    const actor = await signedIn(c);
    if (actor instanceof Response) return actor;
    return c.json(
      { sizes: offeredRunSizes(deps.sizeEnv), default: deploymentRunSize(deps.sizeEnv) },
      200,
      NO_STORE,
    );
  });

  app.put("/api/bots/:botId/run-size", async (c) => {
    const actor = await signedIn(c);
    if (actor instanceof Response) return actor;
    const size = await chosenSize(c);
    if (size instanceof Response) return size;
    const botId = c.req.param("botId");
    const saved = await runAsTenant(actor, () =>
      setBotRunSize(
        deps.prisma,
        { botId, spaceId: actor.spaceId, userId: actor.userId },
        size,
      ),
    );
    return saved ? c.json({ size }, 200, NO_STORE) : c.json({ error: "Not found" }, 404, NO_STORE);
  });

  app.put("/api/threads/:threadId/run-size", async (c) => {
    const actor = await signedIn(c);
    if (actor instanceof Response) return actor;
    const size = await chosenSize(c);
    if (size instanceof Response) return size;
    const threadId = c.req.param("threadId");
    const saved = await runAsTenant(actor, async () =>
      (await memberMayListenToThread(deps.prisma, actor, threadId))
        ? setThreadRunSize(deps.prisma, { threadId, spaceId: actor.spaceId }, size)
        : false,
    );
    return saved ? c.json({ size }, 200, NO_STORE) : c.json({ error: "Not found" }, 404, NO_STORE);
  });
}
