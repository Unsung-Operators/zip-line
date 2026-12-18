type Env = Record<string, string | undefined>;

/** Bus topics whose messages ask for a reconciliation pass right now. */
export const RECONCILE_TRIGGER_TOPICS = [
  "reconciler.tick",
  "run.finished",
  "run.lease-expired",
  "job.enqueued",
] as const;

/**
 * `RECONCILER_MODE` is `interval` (default: the in-process timer runs, as today) or `scheduled`
 * (no in-process timer; passes run when the scheduler tick or a trigger topic asks for one).
 */
export function reconcilerTimersEnabled(env: Env = process.env): boolean {
  const mode = (env.RECONCILER_MODE ?? "interval").trim().toLowerCase();
  if (mode === "interval") return true;
  if (mode === "scheduled") return false;
  throw new Error(`Unknown RECONCILER_MODE "${env.RECONCILER_MODE}". Use interval or scheduled.`);
}

/** The slice of the bus the reconciler needs; `@rakazo/bus`'s `Bus` satisfies it. */
interface TriggerBus {
  subscribe(
    queue: string,
    options: { topic: string },
    handler: () => Promise<void>,
  ): Promise<{ stop(): Promise<void> }>;
}

/**
 * Runs a reconciliation pass for every trigger message. Passes are safe to overlap across
 * processes because each step claims its rows with conditional updates or keyed jobs, and
 * `reconcileOnce` already folds overlapping calls in one process into one pass. A failed pass
 * rejects, so the bus redelivers the trigger.
 */
export async function subscribeReconcilerTriggers(
  bus: TriggerBus,
  reconcileOnce: () => Promise<void>,
  queuePrefix = "reconciler",
) {
  const subscriptions = await Promise.all(
    RECONCILE_TRIGGER_TOPICS.map((topic) =>
      bus.subscribe(`${queuePrefix}-${topic}`, { topic }, reconcileOnce),
    ),
  );
  return { stop: () => Promise.all(subscriptions.map((s) => s.stop())).then(() => undefined) };
}
