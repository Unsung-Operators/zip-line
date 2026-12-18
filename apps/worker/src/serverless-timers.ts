import type { JobPublisher } from "@rakazo/adapter-kit";
import {
  createTimerJobPublisher,
  jobFromWake,
  reconcilerTimersEnabled,
  subscribeReconcilerTriggers,
} from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";

type Env = Record<string, string | undefined>;

/**
 * `WAKE_SCHEDULER=memory|aws` moves future run and routine wakeups onto one-shot timers; the
 * default `none` returns `jobs` untouched. A fired timer enqueues the carried job to run now and
 * logs how late it fired against the time it was due.
 */
export async function withWakeTimers<P extends JobPublisher>(
  jobs: P,
  env: Env = process.env,
): Promise<P> {
  if ((env.WAKE_SCHEDULER ?? "none").trim().toLowerCase() === "none") return jobs;
  // Loaded only when configured, so the AWS SDKs stay out of a default worker's startup.
  const { createWakeLatencyRecorder, createWakeSchedulerFromEnv, wakeLagMs } = await import(
    "@rakazo/bus"
  );
  const latency = createWakeLatencyRecorder();
  const scheduler = createWakeSchedulerFromEnv(env, async (envelope) => {
    latency.record(wakeLagMs(envelope));
    getLogger().info("wake timer fired", {
      "wake.lag_ms": wakeLagMs(envelope),
      ...latency.summary(),
    });
    await jobFromWake(jobs)(envelope);
  });
  return scheduler ? createTimerJobPublisher(jobs, scheduler) : jobs;
}

/**
 * Starts reconciliation: the in-process interval by default, or with `RECONCILER_MODE=scheduled`
 * a pass per message on the bus (scheduler tick, run finished, lease expired, job enqueued).
 */
export async function startReconciliation(
  reconciler: { start(): void; reconcileOnce(): Promise<void> },
  env: Env = process.env,
): Promise<{ stop(): Promise<void> }> {
  if (reconcilerTimersEnabled(env)) {
    reconciler.start();
    return { stop: async () => {} };
  }
  const { createBusFromEnv } = await import("@rakazo/bus");
  return subscribeReconcilerTriggers(createBusFromEnv(env), () => reconciler.reconcileOnce());
}
