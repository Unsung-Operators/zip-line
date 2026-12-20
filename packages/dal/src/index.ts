import type { Db } from "@rakazo/db";
import { resolveDbBackend } from "./config.js";
import { createDynamoHandle } from "./dynamodb/client.js";
import { createDynamoLocks } from "./dynamodb/locks.js";
import { createPostgresLocks } from "./postgres/locks.js";
import { createDalFromParts } from "./registry.js";
import type { Dal } from "./types.js";

export * from "./billing/index.js";
export * from "./computers/index.js";
export * from "./config.js";
export * from "./dynamodb/client.js";
export * from "./dynamodb/keys.js";
export * from "./dynamodb/locks.js";
export * from "./dynamodb/tables.js";
export * from "./dynamodb/unit-of-work.js";
export * from "./files/index.js";
export * from "./identity/index.js";
export * from "./integrations/index.js";
export * from "./memory/index.js";
export * from "./messages/index.js";
export * from "./notifications/index.js";
export * from "./pages/index.js";
export * from "./postgres/locks.js";
export * from "./postgres/unit-of-work.js";
export * from "./registry.js";
export * from "./routines/index.js";
export * from "./runs/index.js";
export { createDynamoRunLeaseStore } from "./runs/run-lease-store.dynamodb.js";
export { createPostgresRunLeaseStore } from "./runs/run-lease-store.postgres.js";
export type { RunSweeper } from "./runs/run-sweeper.dynamodb.js";
export { createDynamoRunSweeper } from "./runs/run-sweeper.dynamodb.js";
export * from "./search/index.js";
export * from "./spaces/index.js";
export * from "./speech/index.js";
export * from "./tasks/index.js";
export * from "./threads/index.js";
export * from "./types.js";
export * from "./usage/index.js";
export * from "./webhooks/index.js";

/**
 * Builds the DAL for the backend `DB_BACKEND` selects. Postgres (default) needs the app's `Db`;
 * DynamoDB reads DYNAMODB_TABLE and, for DynamoDB Local, DYNAMODB_ENDPOINT.
 */
export async function createDalFromEnv(
  options: { db?: Db; env?: Record<string, string | undefined> } = {},
): Promise<Dal> {
  const env = options.env ?? process.env;
  const backend = resolveDbBackend(env);
  if (backend === "postgres") {
    if (!options.db) throw new Error("DB_BACKEND=postgres needs the app's database client.");
    return createDalFromParts(backend, createPostgresLocks(options.db), { postgres: options.db });
  }
  const dynamodb = await createDynamoHandle(env);
  return createDalFromParts(backend, createDynamoLocks(dynamodb), { dynamodb });
}
