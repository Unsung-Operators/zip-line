/**
 * One-shot timers for the serverless stack (B2, epic #1). A timer exists only while something is
 * pending: `schedule` creates it, `cancel` removes it, and a fired timer deletes itself. Timers
 * are keyed, so scheduling a key again moves it.
 */
export type WakeTimer = {
  /** Stable key, for example `run.continue:<runId>`. Scheduling the same key replaces its timer. */
  key: string;
  /** When the timer should fire. */
  at: Date;
  /** Delivered to the target when the timer fires. */
  payload: unknown;
};

export interface WakeScheduler {
  schedule(timer: WakeTimer): Promise<void>;
  /** Removes the timer; a missing or already fired timer is not an error. */
  cancel(key: string): Promise<void>;
  close(): Promise<void>;
}

/** What a fired timer delivers: the payload plus when it was due, so lag can be measured. */
export type WakeEnvelope = { key: string; dueAt: string; payload: unknown };
