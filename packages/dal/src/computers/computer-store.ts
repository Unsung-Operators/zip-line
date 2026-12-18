import { defineStore } from "../types.js";

/**
 * The `Computer` row (D5, epic #1): one record per computer a space keeps, holding its lifecycle
 * state, control lease, home storage pointers and sizing. Relations (bots, execution leases,
 * updates, home versions, deletion notice) are not part of the row; each moves with its own
 * store.
 *
 * Writes are compare-and-set: `update` applies a patch only while the `guard` still holds, and
 * says whether it did. That is how lifecycle claims (booting, suspending) stay exclusive on
 * both backends without `FOR UPDATE` or `updateMany` predicates leaking into callers.
 */
export type ComputerRow = {
  readonly id: string;
  readonly spaceId: string;
  readonly userId: string;
  /** `team`, `dedicated` or `member`. */
  readonly scope: string;
  readonly scopeKey: string;
  readonly homeKey: string;
  readonly homeRevision: string;
  readonly homeRevisionAt: Date | null;
  readonly autoRecoveredAt: Date | null;
  readonly restorePending: boolean;
  readonly homeStorageId: string | null;
  readonly homeStorageKey: string | null;
  readonly homeStorageRevision: string | null;
  readonly homeDiskProvider: string | null;
  readonly homeDiskId: string | null;
  readonly homeDiskMountTokenId: string | null;
  readonly kind: string;
  readonly providerRef: string | null;
  readonly state: string;
  readonly controlHolder: string;
  readonly controlLeaseId: string | null;
  readonly controlLeaseExpiresAt: Date | null;
  readonly controlBotId: string | null;
  readonly controlUserId: string | null;
  readonly controlFence: number;
  readonly screenUrl: string | null;
  readonly screenGeneration: number;
  readonly runningSince: Date | null;
  readonly size: string;
  readonly runningSize: string | null;
  readonly runningSizeSince: Date | null;
  readonly diskUsedBytes: bigint | null;
  readonly diskFreeBytes: bigint | null;
  readonly diskDismissedPercent: number | null;
  readonly ownConnection: boolean;
  readonly maintenanceId: string | null;
  readonly memberBotId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** What a new computer starts from; every other field takes its default. */
export type ComputerCreate = {
  readonly spaceId: string;
  readonly userId: string;
  readonly scope: string;
  readonly scopeKey: string;
  readonly homeKey: string;
  readonly kind: string;
  readonly memberBotId?: string | null;
};

/**
 * Fields a write may change. Identity (`id`, `spaceId`, `createdAt`) and the two unique keys
 * (`scopeKey`, `homeKey`) are fixed for the life of the row.
 */
export type ComputerPatch = Partial<
  Omit<ComputerRow, "id" | "spaceId" | "scopeKey" | "homeKey" | "createdAt">
>;

/**
 * Conditions a patch applies under. Every given field must equal the row's current value;
 * `state` may list several acceptable states. `updatedAt` is the claim stamp lifecycle code
 * compares to tell its own claim from a later one.
 */
export type ComputerGuard = {
  readonly state?: string | readonly string[];
  readonly updatedAt?: Date;
  readonly maintenanceId?: string | null;
  readonly providerRef?: string | null;
  readonly controlLeaseId?: string | null;
};

/** A computer that runs, as the run ledger's reconcile needs it. */
export type RunningComputer = ComputerRow & { readonly runningSince: Date };

export interface ComputerStore {
  get(id: string): Promise<ComputerRow | undefined>;
  getByScopeKey(scopeKey: string): Promise<ComputerRow | undefined>;
  /** The computer that holds this home key, which is unique across computers. */
  getByHomeKey(homeKey: string): Promise<ComputerRow | undefined>;
  /**
   * Returns the computer with this `scopeKey`, creating it first when there is none (so two
   * callers racing get the same computer). Throws when `homeKey` already belongs to another
   * computer: the caller picks a free one (see `getByHomeKey`).
   */
  ensure(input: ComputerCreate): Promise<ComputerRow>;
  /**
   * Applies `patch` when the computer exists and `guard` holds, and bumps `updatedAt` unless the
   * patch sets it. False when the row is gone or the guard failed; nothing is written then.
   */
  update(id: string, patch: ComputerPatch, guard?: ComputerGuard): Promise<boolean>;
  /** Removes the computer row; false when it was already gone. */
  delete(id: string): Promise<boolean>;
  /**
   * Computers in `running` or `suspending` with a `runningSince`, other than host (`desktop`)
   * computers: the ones whose provider time is being billed.
   */
  listRunning(): Promise<RunningComputer[]>;
}

export const COMPUTER_STORE = defineStore<ComputerStore>("ComputerStore");
