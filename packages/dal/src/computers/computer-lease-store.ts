import { defineStore } from "../types.js";

/**
 * The execution lease (D5, epic #1): which run of a bot is using a computer right now. There is
 * at most one lease per `(computerId, botId)`. The row is never deleted when a run lets go; it
 * is expired in place (`expire`) so the next holder's `fence` keeps counting up. That fence is
 * what lets a still-open screen session of the previous run be refused as stale.
 */
export type ComputerLease = {
  readonly computerId: string;
  readonly botId: string;
  readonly runId: string;
  readonly fence: number;
  readonly expiresAt: Date;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** Who holds a lease, as a run remembers it. */
export type ComputerLeaseHolder = Pick<ComputerLease, "computerId" | "botId" | "runId" | "fence">;

/**
 * Picks leases. Every given field must match; at least one of `computerId`, `botIds` and
 * `runIds` is required (there is no "all leases" read).
 */
export type ComputerLeaseSelector = {
  readonly computerId?: string;
  readonly botIds?: readonly string[];
  readonly runIds?: readonly string[];
  /** Skip leases of this bot (a lease held by some other bot). */
  readonly exceptBotId?: string;
  /** Skip leases of this run (a lease held by another run). */
  readonly exceptRunId?: string;
  /** Keep only the lease at this fence (the holder that is letting go, not a newer one). */
  readonly fence?: number;
  /** Keep only leases that are still unexpired at this instant. */
  readonly liveAt?: Date;
};

export type AcquireComputerLease = {
  readonly computerId: string;
  readonly botId: string;
  readonly runId: string;
  readonly now: Date;
  readonly expiresAt: Date;
  /**
   * Whether a live lease already held by this same run may be taken over (a worker resuming its
   * own run). Other runs' live leases are never taken.
   */
  readonly reclaimOwnRun: boolean;
  /**
   * The fence of a bot's first lease on this computer (later leases count up from the last).
   * Given as a function when working it out costs a read, which is then made only when there
   * is no lease row yet.
   */
  readonly firstFence: number | (() => Promise<number>);
};

export interface ComputerLeaseStore {
  get(computerId: string, botId: string): Promise<ComputerLease | undefined>;
  list(selector: ComputerLeaseSelector): Promise<ComputerLease[]>;
  /**
   * Takes the `(computerId, botId)` lease for `runId`: creates it, or reuses an expired one (or
   * this run's own when `reclaimOwnRun`), raising `fence` by one. Returns the new fence, or
   * undefined when another run holds a live lease (the caller reports the computer busy).
   */
  acquire(input: AcquireComputerLease): Promise<number | undefined>;
  /**
   * Moves a live lease's expiry to `expiresAt` while `holder` (run and fence) still owns it.
   * False when the lease expired, moved on or is gone.
   */
  extend(holder: ComputerLeaseHolder, now: Date, expiresAt: Date): Promise<boolean>;
  /** Expires matching leases in place (a fencing tombstone). Returns how many it changed. */
  expire(selector: Omit<ComputerLeaseSelector, "liveAt">): Promise<number>;
  /** Deletes every lease of a bot, fence history included. For a bot that is going away. */
  deleteForBots(botIds: readonly string[]): Promise<void>;
}

export const COMPUTER_LEASE_STORE = defineStore<ComputerLeaseStore>("ComputerLeaseStore");
