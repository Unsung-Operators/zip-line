import { defineStore } from "../types.js";
import type { createDynamoAuthAdapter } from "./auth-adapter.dynamodb.js";

/**
 * Where the auth library keeps its rows (D4, epic #1). Postgres keeps the library's own Prisma
 * adapter, so it answers undefined; DynamoDB answers the adapter in `auth-adapter.dynamodb.ts`.
 */
export type AuthDatabase = ReturnType<typeof createDynamoAuthAdapter>;

export interface AuthDatabaseStore {
  adapter(): AuthDatabase | undefined;
}

export const AUTH_DATABASE_STORE = defineStore<AuthDatabaseStore>("AuthDatabaseStore");
