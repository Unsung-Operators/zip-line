import { verifySocketGrant } from "./grant.js";
import { createSocketRouter } from "./route-handler.js";
import type { ConnectionPusher, ConnectionStore, EventLog } from "./types.js";

type Env = Record<string, string | undefined>;

type SocketLambdaEvent = {
  requestContext: { routeKey: string; connectionId: string; domainName?: string; stage?: string };
  body?: string | null;
  queryStringParameters?: Record<string, string | undefined> | null;
};

type Dependencies = {
  secret: string;
  connections: ConnectionStore;
  events: EventLog;
  pusherFor(endpoint: string): Promise<ConnectionPusher>;
};

/** The Lambda behind the WebSocket API: every route goes through `createSocketRouter`. */
export function createSocketLambda(load: () => Promise<Dependencies>, env: Env = process.env) {
  let loaded: Promise<Dependencies> | undefined;
  const pushers = new Map<string, Promise<ConnectionPusher>>();
  return async function handler(event: SocketLambdaEvent): Promise<{ statusCode: number }> {
    loaded ??= load().catch((error) => {
      loaded = undefined;
      throw error;
    });
    const deps = await loaded;
    const { domainName, stage } = event.requestContext;
    const endpoint =
      env.REALTIME_WS_ENDPOINT ?? (domainName && stage ? `https://${domainName}/${stage}` : "");
    if (!endpoint) throw new Error("No WebSocket management endpoint for this event.");
    let pusher = pushers.get(endpoint);
    if (!pusher) {
      pusher = deps.pusherFor(endpoint);
      pushers.set(endpoint, pusher);
    }
    const route = createSocketRouter({
      connections: deps.connections,
      events: deps.events,
      pusher: await pusher,
      async authenticate(incoming) {
        const grant = verifySocketGrant(deps.secret, incoming.queryStringParameters?.ticket);
        return grant?.kind === "connect" ? { userId: grant.userId } : null;
      },
      async authorize(userId, topic, token) {
        const grant = verifySocketGrant(deps.secret, token);
        return grant?.kind === "topic" && grant.userId === userId && grant.topic === topic;
      },
    });
    return route(event);
  };
}
