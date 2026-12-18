import type { RealtimeFanout } from "@rakazo/adapter-kit";
import { getLogger } from "@rakazo/logging";
import { createApiGatewayPusher } from "./api-gateway-pusher.js";
import { createDynamoSocketStores } from "./dynamo-stores.js";
import type { FanoutRelay } from "./websocket-fanout.js";
import { WebSocketRealtimeFanout } from "./websocket-fanout.js";

/** The slice of `@rakazo/bus`'s `Bus` the relay needs. */
type RelayBus = {
  publish(topic: string, payload: unknown): Promise<unknown>;
  subscribe<T>(
    queue: string,
    options: { topic: string },
    handler: (message: { payload: T }) => Promise<void>,
  ): Promise<{ stop(): Promise<void> }>;
};

type Env = Record<string, string | undefined>;

const RELAY_BUS_TOPIC = "realtime.signal";

/** One queue per process: every process must see every signal for its own subscribers. */
function createBusRelay(bus: RelayBus, instance: string): FanoutRelay {
  return {
    async publish(message) {
      await bus.publish(RELAY_BUS_TOPIC, message);
    },
    async listen(onMessage) {
      const subscription = await bus.subscribe<{ origin: string; topic: string; payload: string }>(
        `realtime-${instance}`,
        { topic: RELAY_BUS_TOPIC },
        async (message) => onMessage(message.payload),
      );
      return () => subscription.stop();
    },
  };
}

/**
 * `REALTIME_DRIVER=websocket` selects the API Gateway fanout; anything else (the default)
 * returns undefined so the caller keeps the Postgres or in-memory fanout. Needs
 * `REALTIME_WS_ENDPOINT` (the WebSocket API's https management URL) and `DYNAMODB_TABLE`.
 */
export async function createWebSocketRealtimeFromEnv(
  env: Env,
  createBus: () => RelayBus,
): Promise<RealtimeFanout | undefined> {
  if ((env.REALTIME_DRIVER ?? "").trim().toLowerCase() !== "websocket") return undefined;
  const endpoint = env.REALTIME_WS_ENDPOINT;
  if (!endpoint) throw new Error("REALTIME_DRIVER=websocket needs REALTIME_WS_ENDPOINT.");
  const { createDynamoHandle } = await import("@rakazo/dal");
  const handle = await createDynamoHandle(env);
  const stores = await createDynamoSocketStores({ doc: handle.doc, table: handle.table });
  return new WebSocketRealtimeFanout({
    ...stores,
    pusher: await createApiGatewayPusher({ endpoint }),
    relay: createBusRelay(createBus(), `${process.pid}-${Date.now().toString(36)}`),
    onError: (message, error) => getLogger().warn(message, { error: String(error) }),
  });
}
