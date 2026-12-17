import { defineStore } from "../types.js";

/**
 * Computer run ledger (D5, epic #1): one record per stretch a computer ran at its provider, which
 * is what sandbox providers bill. Records outlive their computer, space and user, so the ledger
 * is not tenant-bound. Recording never fails the lifecycle transition that calls it: every
 * write method logs and swallows its own failures, on both backends.
 *
 * How a run ended:
 * - `stopped`: stopped on request (stop button, computer switch, archived bot).
 * - `idle` / `active_limit`: idle shutdown, or the cap on one continuous stretch.
 * - `allowance`: the organization spent this period's computer allowance.
 * - `replaced`: torn down by update, recovery or reset; the replacement starts a new run.
 * - `gone`: the provider had already stopped or lost the sandbox.
 * - `deleted`: destroyed with its computer, bot, space or account.
 * - `reconciled`: the end was never seen; a later start or the reconciler found it stopped.
 */
export type ComputerRunEnd =
  | "stopped"
  | "idle"
  | "active_limit"
  | "allowance"
  | "replaced"
  | "gone"
  | "deleted"
  | "reconciled";

export type ComputerRunRecord = {
  readonly computerId: string;
  readonly spaceId: string | null;
  readonly userId: string | null;
  readonly kind: string;
  readonly size: string | null;
  readonly providerRef: string | null;
  readonly ownConnection: boolean;
  readonly startedAt: Date;
  /** Null while running. */
  readonly endedAt: Date | null;
  readonly endReason: string | null;
  readonly lastSeenAt: Date | null;
};

/** The computer fields a run starts from. */
export type ComputerRunSubject = {
  readonly id: string;
  readonly spaceId: string;
  readonly userId: string;
  readonly kind: string;
  readonly providerRef: string | null;
  readonly runningSize?: string | null;
  readonly runningSizeSince?: Date | null;
  readonly ownConnection?: boolean;
};

export type ComputerRunStretch = { readonly id: string; readonly runningSince?: Date | null };

export interface ComputerRunStore {
  /**
   * Records the run that began at `startedAt` and closes an earlier open run with `previousEnd`.
   * Idempotent per (computer, startedAt). Host (`desktop`) computers are never recorded.
   */
  recordStart(
    computer: ComputerRunSubject,
    startedAt: Date,
    previousEnd?: ComputerRunEnd,
  ): Promise<void>;
  /** Notes the stretch that began at `runningSince` was just seen running. */
  recordSeen(computer: ComputerRunStretch): Promise<void>;
  /**
   * Closes the run of the stretch that began at `runningSince`; a newer run stays open. Without
   * a start it closes every open run. A `gone` end is placed at `lastSeenAt` when there is one.
   */
  recordEnd(computer: ComputerRunStretch, reason: ComputerRunEnd): Promise<void>;
  /**
   * Repairs what the lifecycle did not record: closes open runs whose computer is gone, stopped
   * or on a newer stretch, and opens the run of a running computer that has none.
   */
  reconcile(now?: Date): Promise<void>;
  /** A computer's runs, oldest first. */
  list(computerId: string): Promise<ComputerRunRecord[]>;
  /** Whether the latest run on `providerRef` was on the owner's own provider account. */
  ownConnectionOf(computerId: string, providerRef: string | null): Promise<boolean | undefined>;
}

export const COMPUTER_RUN_STORE = defineStore<ComputerRunStore>("ComputerRunStore");
