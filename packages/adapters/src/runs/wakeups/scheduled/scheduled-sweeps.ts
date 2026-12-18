type Env = Record<string, string | undefined>;

/** Bus topic a scheduler publishes to once an hour to run every API housekeeping sweep. */
export const SWEEP_TRIGGER_TOPIC = "sweep.hourly";

/**
 * `SWEEP_MODE` is `interval` (default: each API instance runs its sweeps at startup and hourly
 * from an in-process timer, as today) or `scheduled` (no timer and no startup query; a sweep
 * runs when `sweep.hourly` is published, so an idle database sees one pass an hour at most).
 */
export function sweepTimersEnabled(env: Env = process.env): boolean {
  const mode = (env.SWEEP_MODE ?? "interval").trim().toLowerCase();
  if (mode === "interval") return true;
  if (mode === "scheduled") return false;
  throw new Error(`Unknown SWEEP_MODE "${env.SWEEP_MODE}". Use interval or scheduled.`);
}

/** The slice of the bus a sweep needs; `@rakazo/bus`'s `Bus` satisfies it. */
interface SweepBus {
  subscribe(
    queue: string,
    options: { topic: string },
    handler: () => Promise<void>,
  ): Promise<{ stop(): Promise<void> }>;
}

/**
 * Runs `sweep` for every trigger message. Each sweep claims its work with conditional updates,
 * so a duplicate or overlapping delivery is safe. A failed sweep rejects and the bus redelivers.
 */
export function subscribeSweepTrigger(
  bus: SweepBus,
  name: string,
  sweep: (signal: AbortSignal) => Promise<void>,
) {
  const stopping = new AbortController();
  const subscribed = bus.subscribe(`sweep-${name}`, { topic: SWEEP_TRIGGER_TOPIC }, () =>
    sweep(stopping.signal),
  );
  return async () => {
    stopping.abort();
    await (await subscribed).stop();
  };
}
