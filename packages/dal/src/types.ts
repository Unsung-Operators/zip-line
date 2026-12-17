/**
 * Data access layer. Code asks the registry for an operation-level store (for example
 * `RunStore.claimNext()`), never for a generic query builder, so each backend implements the
 * operation in its own native way. Postgres keeps today's Prisma code behind the interface;
 * DynamoDB uses key design, conditional writes and TransactWriteItems.
 */
export const DB_BACKENDS = ["postgres", "dynamodb"] as const;
export type DbBackend = (typeof DB_BACKENDS)[number];

/** A lease on a key. `fence` rises with every new holder; stamp writes with it to reject stale holders. */
export type HeldLock = {
  readonly key: string;
  readonly fence: number;
  /** Aborts once the lease is lost, a renewal cannot land in time, or the caller's signal aborts. */
  readonly signal: AbortSignal;
};

export type LockOptions = {
  /** How long the lease outlives its last renewal; it is renewed every fifth of this. */
  ttlMs: number;
  signal?: AbortSignal;
};

/** Another holder has the lock. */
export class LockHeldError extends Error {
  override readonly name = "LockHeldError";
  constructor(readonly key: string) {
    super(`Another process holds the lock on ${key}`);
  }
}

/** The lease lapsed or was taken over while the work ran. */
export class LockLostError extends Error {
  override readonly name = "LockLostError";
  constructor(readonly key: string) {
    super(`Lost the lock on ${key}`);
  }
}

/**
 * Mutual exclusion across processes. Replaces Postgres advisory locks and `FOR UPDATE`.
 * Postgres: the `leases` table via `withLease`. DynamoDB: conditional writes with lease expiry.
 */
export interface Locks {
  /** Runs `work` while this process alone holds `key`; throws `LockHeldError` at once if another does. */
  withLock<T>(key: string, options: LockOptions, work: (lock: HeldLock) => Promise<T>): Promise<T>;
}

/**
 * Atomic multi-write. `Tx` is the backend's own transaction handle (a Prisma transaction client
 * for Postgres, a write collector for DynamoDB), so a store implementation uses the native one.
 * DynamoDB caps a transaction at 100 items: a unit of work that needs more must be split or
 * redesigned, and exceeding the cap throws `UnitOfWorkTooLargeError` instead of partly writing.
 */
export interface UnitOfWork<Tx> {
  run<T>(work: (tx: Tx) => Promise<T>): Promise<T>;
}

export class UnitOfWorkTooLargeError extends Error {
  override readonly name = "UnitOfWorkTooLargeError";
  constructor(
    readonly items: number,
    readonly limit: number,
  ) {
    super(`A unit of work wrote ${items} items; DynamoDB transactions allow ${limit}`);
  }
}

/** The backend-specific parts a store implementation may need. */
export type BackendHandles = {
  postgres?: import("@rakazo/db").Db;
  dynamodb?: import("./dynamodb/client.js").DynamoHandle;
};

/** One store, written once per backend. */
export type StoreFactories<S> = {
  [B in DbBackend]?: (handles: BackendHandles) => S;
};

/** Names a store type so callers get it back fully typed. */
export type StoreToken<S> = { readonly name: string; readonly _type?: S };

export function defineStore<S>(name: string): StoreToken<S> {
  return { name };
}

export interface Dal {
  readonly backend: DbBackend;
  readonly locks: Locks;
  /** The store registered for this token on the active backend. */
  store<S>(token: StoreToken<S>): S;
}
