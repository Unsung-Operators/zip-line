import type { Db } from "@rakazo/db";
import { LeaseHeldError, LeaseLostError, withLease } from "@rakazo/db";
import type { Locks } from "../types.js";
import { LockHeldError, LockLostError } from "../types.js";

/** Locks on the existing `leases` table. Behaviour is `withLease`'s, unchanged. */
export function createPostgresLocks(db: Db): Locks {
  return {
    async withLock(key, options, work) {
      try {
        return await withLease(db, key, options, (lease) => work(lease));
      } catch (error) {
        if (error instanceof LeaseHeldError) throw new LockHeldError(key);
        if (error instanceof LeaseLostError) throw new LockLostError(key);
        throw error;
      }
    },
  };
}
