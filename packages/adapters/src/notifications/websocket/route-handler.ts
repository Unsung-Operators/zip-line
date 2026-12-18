import type {
  ConnectionPusher,
  ConnectionStore,
  EventLog,
  SocketClientMessage,
  SocketServerMessage,
} from "./types.js";

/** The parts of an API Gateway v2 WebSocket event the router reads. */
type SocketRouteEvent = {
  requestContext: { routeKey: string; connectionId: string };
  body?: string | null;
  headers?: Record<string, string | undefined>;
  queryStringParameters?: Record<string, string | undefined> | null;
};

type SocketRouteOptions = {
  connections: ConnectionStore;
  events: EventLog;
  pusher: ConnectionPusher;
  /** Sign-in check at `$connect`; reject to refuse the socket. Uses the existing session. */
  authenticate(event: SocketRouteEvent): Promise<{ userId: string } | null>;
  /** Whether this user may listen to a topic. */
  authorize(userId: string, topic: string, grant?: string): Promise<boolean>;
  replayLimit?: number;
};

const OK = { statusCode: 200 };

// Kept local so the socket Lambda bundle does not pull in the fanout and its logging.
const encodeServerMessage = (message: SocketServerMessage) => JSON.stringify(message);

function parseClientMessage(body: string | null | undefined): SocketClientMessage | undefined {
  if (!body) return undefined;
  try {
    const value = JSON.parse(body) as Record<string, unknown>;
    if (value.action === "ping") return { action: "ping" };
    if (typeof value.topic !== "string" || value.topic === "") return undefined;
    if (value.action === "unsubscribe") return { action: "unsubscribe", topic: value.topic };
    if (value.action === "subscribe") {
      return {
        action: "subscribe",
        topic: value.topic,
        ...(typeof value.since === "string" ? { since: value.since } : {}),
        ...(typeof value.grant === "string" ? { grant: value.grant } : {}),
      };
    }
  } catch {
    // Falls through to a rejected message.
  }
  return undefined;
}

/**
 * Routes `$connect`, `$disconnect` and `$default` frames. A subscribe registers the connection
 * for a topic and then replays everything after `since`, so a client that reconnects misses
 * nothing within the event log's retention. Registering first closes the gap in which an event
 * could land between the replay read and the registration.
 */
export function createSocketRouter(options: SocketRouteOptions) {
  const limit = options.replayLimit ?? 200;
  const send = (connectionId: string, message: SocketServerMessage) =>
    options.pusher.post(connectionId, encodeServerMessage(message));

  return async function route(event: SocketRouteEvent): Promise<{ statusCode: number }> {
    const { routeKey, connectionId } = event.requestContext;
    if (routeKey === "$connect") {
      const identity = await options.authenticate(event);
      if (!identity) return { statusCode: 401 };
      await options.connections.setOwner(connectionId, identity.userId);
      return OK;
    }
    if (routeKey === "$disconnect") {
      await options.connections.removeConnection(connectionId);
      return OK;
    }
    const message = parseClientMessage(event.body);
    if (!message) {
      await send(connectionId, { type: "error", reason: "invalid message" });
      return { statusCode: 400 };
    }
    if (message.action === "ping") {
      await send(connectionId, { type: "pong" });
      return OK;
    }
    if (message.action === "unsubscribe") {
      await options.connections.removeTopic(connectionId, message.topic);
      return OK;
    }
    const userId = await options.connections.ownerOf(connectionId);
    if (!userId || !(await options.authorize(userId, message.topic, message.grant))) {
      await send(connectionId, { type: "error", topic: message.topic, reason: "forbidden" });
      return { statusCode: 403 };
    }
    await options.connections.add(connectionId, message.topic);
    const missed = await options.events.since(message.topic, message.since, limit);
    for (const entry of missed) {
      await send(connectionId, {
        type: "event",
        topic: message.topic,
        id: entry.id,
        payload: entry.payload,
      });
    }
    await send(connectionId, {
      type: "subscribed",
      topic: message.topic,
      last: missed.at(-1)?.id ?? message.since ?? null,
    });
    return OK;
  };
}
