import { subscribeSweepTrigger, sweepTimersEnabled } from "@rakazo/adapters";

const HOUR_MS = 60 * 60 * 1000;

/**
 * Runs the sweep at startup and hourly; every API instance may run it, so sweeps claim their work.
 * Stopping aborts the signal a running sweep was given and waits for it to return.
 */
export function startHourlySweep(
  sweep: (signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void,
) {
  const stopping = new AbortController();
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= sweep(stopping.signal)
      .catch(onError)
      .finally(() => {
        running = undefined;
      });
  };
  const timer = setInterval(tick, HOUR_MS);
  timer.unref();
  tick();
  return async () => {
    clearInterval(timer);
    stopping.abort();
    await running;
  };
}

/**
 * `startHourlySweep` by default. With `SWEEP_MODE=scheduled` there is no timer and no startup
 * pass: the sweep runs when `sweep.hourly` arrives on the bus, so an idle database stays quiet.
 */
export async function startScheduledSweep(
  name: string,
  sweep: (signal: AbortSignal) => Promise<void>,
  onError: (error: unknown) => void,
  env: Record<string, string | undefined> = process.env,
) {
  if (sweepTimersEnabled(env)) return startHourlySweep(sweep, onError);
  // Loaded only when configured, so the AWS SDKs stay out of a default server's startup.
  const { createBusFromEnv } = await import("@rakazo/bus");
  return subscribeSweepTrigger(createBusFromEnv(env), name, sweep);
}
