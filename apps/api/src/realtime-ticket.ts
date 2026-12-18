import { issueSocketTicket } from "@rakazo/adapters";
import type { Actor } from "@rakazo/contracts";
import type { Hono } from "hono";

type Env = Record<string, string | undefined>;

/**
 * `POST /api/realtime/ticket`: a signed, one-minute ticket for opening the WebSocket API, plus
 * the socket URL. The session and Space membership are checked here, where the session lives,
 * so the socket Lambda only verifies a signature. Mounted only when `REALTIME_DRIVER=websocket`
 * and `REALTIME_TICKET_SECRET` and `REALTIME_WS_URL` are set.
 */
export function mountRealtimeTicketRoute(
  app: Hono,
  deps: { sessionActor: (request: Request) => Promise<Actor | null>; env: Env },
): void {
  const { env } = deps;
  const secret = env.REALTIME_TICKET_SECRET;
  const url = env.REALTIME_WS_URL;
  if ((env.REALTIME_DRIVER ?? "").trim().toLowerCase() !== "websocket" || !secret || !url) {
    return;
  }
  app.post("/api/realtime/ticket", async (c) => {
    const headers = { "cache-control": "no-store" };
    const actor = await deps.sessionActor(c.req.raw);
    if (!actor) return c.text("Unauthorized", 401, headers);
    const ticket = issueSocketTicket(secret, { userId: actor.userId, spaceId: actor.spaceId });
    return c.json({ url, ticket }, 200, headers);
  });
}
