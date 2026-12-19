import { defineStore } from "../types.js";

/**
 * The run lease protocol (D1, epic #1): claiming a due run, keeping its lease alive and ending
 * it, with a fence that rises on every claim so a stale worker's writes are rejected. Every
 * method is one conditional write on both backends, so two workers never claim the same run.
 */
export type RunLeaseStatus = "queued" | "leased" | "running" | "completed" | "failed";

export type RunRef = { readonly spaceId: string; readonly runId: string };

export type RunLeaseState = {
  readonly status: RunLeaseStatus;
  readonly leaseOwner: string | null;
  readonly fence: number;
  readonly leaseExpiresAt: Date | null;
  readonly wakeAt: Date | null;
};

/** Ids a Postgres run row needs for its foreign keys; DynamoDB stores them as plain attributes. */
export type NewRun = RunRef & {
  readonly botId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly userId: string;
  readonly trigger: string;
  /** The routine this run belongs to, when it has one; a delete of the routine then waits for it. */
  readonly routineId?: string;
  /** The run waits for this time before it may be claimed. */
  readonly wakeAt?: Date;
};

/**
 * What a reader outside the lease protocol needs of a run: whether it still runs and whether it
 * was cancelled by its user (`cancelled` with no `error`) or by the system (`error` says why).
 * `status` is the stored text, so states the lease protocol does not know, like `cancelled`, show.
 */
type RunOutcome = {
  readonly status: string;
  readonly error: string | null;
  readonly leaseExpiresAt: Date | null;
};

type ClaimOptions = { workerId: string; now: Date; leaseMs: number };
type HolderOptions = { workerId: string; fence: number };

export interface RunLeaseStore {
  create(run: NewRun): Promise<void>;
  get(ref: RunRef): Promise<RunLeaseState | undefined>;
  /**
   * Takes a due run: queued and not waiting for `wakeAt`, or leased/running with a lapsed lease.
   * Returns the new fence, or undefined when the run is not due or another worker holds it.
   */
  claim(ref: RunRef, options: ClaimOptions): Promise<{ fence: number } | undefined>;
  /** The run's status, error and lease end, or undefined when the run does not exist. */
  getOutcome(ref: RunRef): Promise<RunOutcome | undefined>;
  /**
   * Cancels a run that has not finished (queued, leased or running); the optional `error` records
   * a system cancel, none a user stop. False when the run is missing or already finished.
   */
  cancel(ref: RunRef, options?: { error?: string }): Promise<boolean>;
  /** Moves a leased run to running. False when the holder's fence is stale. */
  start(ref: RunRef, holder: HolderOptions): Promise<boolean>;
  /** Extends the lease. False when the lease lapsed or another worker took the run. */
  heartbeat(ref: RunRef, holder: HolderOptions & { now: Date; leaseMs: number }): Promise<boolean>;
  /** Ends the holder's lease: back to queued (optionally waiting until `wakeAt`), or finished. */
  release(
    ref: RunRef,
    holder: HolderOptions,
    outcome: { status: "queued"; wakeAt?: Date } | { status: "completed" | "failed" },
  ): Promise<boolean>;
}

export const RUN_LEASE_STORE = defineStore<RunLeaseStore>("RunLeaseStore");
