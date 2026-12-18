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

/**
 * `DAL_ROUTINES_APPROVALS` (D6, #25): off by default, so callers keep today's Prisma code. On, a
 * caller that has been switched takes the routine and approval-rule stores from the DAL.
 */
export function dalRoutinesApprovalsEnabled(env: Env = process.env): boolean {
  const raw = (env.DAL_ROUTINES_APPROVALS ?? "").trim().toLowerCase();
  return ["1", "true", "on", "yes", "enabled"].includes(raw);
}
