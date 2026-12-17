import type { DbBackend } from "./types.js";
import { DB_BACKENDS } from "./types.js";

type Env = Record<string, string | undefined>;

/**
 * `DB_BACKEND` selects the data backend: `postgres` (default, today's behaviour) or `dynamodb`.
 * `DATA_BACKEND` is accepted as an alias.
 */
export function resolveDbBackend(env: Env = process.env): DbBackend {
  const raw = (env.DB_BACKEND ?? env.DATA_BACKEND ?? "postgres").trim().toLowerCase();
  if ((DB_BACKENDS as readonly string[]).includes(raw)) return raw as DbBackend;
  throw new Error(`Unknown DB_BACKEND "${raw}". Use ${DB_BACKENDS.join(" or ")}.`);
}
