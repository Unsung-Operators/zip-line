import type { RealtimeFanout } from "@rakazo/adapter-kit";
import {
  createWebSocketRealtimeFromEnv,
  InMemoryRealtimeFanout,
  PostgresRealtimeFanout,
} from "@rakazo/adapters";
import { createBusFromEnv } from "@rakazo/bus";
import type { Pool } from "@rakazo/db";

/**
 * The API's realtime fanout: a test override, else API Gateway WebSockets when
 * `REALTIME_DRIVER=websocket`, else Postgres LISTEN/NOTIFY, else in memory without a pool.
 */
export async function selectRealtimeFanout(options: {
  override?: RealtimeFanout;
  pool: Pool | undefined;
  realtimeDatabaseUrl: string;
}): Promise<RealtimeFanout> {
  return (
    options.override ??
    (await createWebSocketRealtimeFromEnv(process.env, () => createBusFromEnv(process.env))) ??
    (options.pool
      ? new PostgresRealtimeFanout({
          connectionString: options.realtimeDatabaseUrl,
          publisher: options.pool,
        })
      : new InMemoryRealtimeFanout())
  );
}
