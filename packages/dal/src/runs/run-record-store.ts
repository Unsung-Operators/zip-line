import { defineStore } from "../types.js";
import type { RunRef } from "./run-lease-store.js";

/**
 * What a chat turn needs of a run row beyond the lease (D1, epic #1): create it with its client
 * nonce, read it, change its descriptive fields, and list the runs of a thread. The lease and
 * status protocol stays in `RunLeaseStore`, and both stores address the same item, so a run made
 * here is claimed there. Status and lease fields are therefore never changed by `update`.
 * Routine runs, wakeups, browser routing and notification marks are not part of this store yet.
 */
export type RunRecord = {
  readonly spaceId: string;
  readonly id: string;
  readonly botId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly userId: string;
  readonly trigger: string;
  /** The stored status text, as `RunLeaseStore` and its `cancel` leave it. */
  readonly status: string;
  readonly error: string | null;
  readonly checkpoint: string | null;
  readonly runSize: string | null;
  readonly clientNonce: string | null;
  readonly sourceMessageId: string | null;
  readonly routineId: string | null;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
  readonly modelPinned: boolean;
  readonly promptVersion: string | null;
  readonly wakeAt: Date | null;
  readonly firstResponseAt: Date | null;
  readonly startedAt: Date | null;
  readonly completedAt: Date | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

export type NewRunRecord = RunRef & {
  readonly botId: string;
  readonly threadId: string;
  readonly taskId: string;
  readonly userId: string;
  readonly trigger: string;
  readonly routineId?: string;
  readonly wakeAt?: Date;
  /** One run per (space, nonce): a repeated create returns the first run. */
  readonly clientNonce?: string;
  readonly sourceMessageId?: string;
  readonly modelProvider?: string;
  readonly modelId?: string;
  readonly thinkingLevel?: string;
  readonly modelPinned?: boolean;
  readonly promptVersion?: string;
  readonly runSize?: string;
};

/** The descriptive fields `update` may change; null clears one. */
export type RunChanges = {
  readonly error?: string | null;
  readonly checkpoint?: string | null;
  readonly runSize?: string | null;
  readonly modelProvider?: string | null;
  readonly modelId?: string | null;
  readonly thinkingLevel?: string | null;
  readonly modelPinned?: boolean;
  readonly promptVersion?: string | null;
  readonly firstResponseAt?: Date | null;
  readonly startedAt?: Date | null;
  readonly completedAt?: Date | null;
};

export interface RunRecordStore {
  /** Adds a queued run. When the nonce was used before in the space, returns that run, `created: false`. */
  create(run: NewRunRecord): Promise<{ run: RunRecord; created: boolean }>;
  get(ref: RunRef): Promise<RunRecord | undefined>;
  /** The space's run for this client nonce. */
  getByNonce(input: { spaceId: string; clientNonce: string }): Promise<RunRecord | undefined>;
  /** Applies the changes; undefined when the run does not exist. */
  update(ref: RunRef, changes: RunChanges): Promise<RunRecord | undefined>;
  /** The thread's runs, newest first. `statuses` keeps only runs in one of those states. */
  listByThread(input: {
    spaceId: string;
    threadId: string;
    statuses?: readonly string[];
    limit?: number;
  }): Promise<RunRecord[]>;
}

export const RUN_RECORD_STORE = defineStore<RunRecordStore>("RunRecordStore");
