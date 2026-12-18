import type { JobPublisher } from "@rakazo/adapter-kit";
import type { RunSignals } from "@rakazo/adapters";
import {
  BusJobQueue,
  createTimerJobPublisher,
  jobFromWake,
  reconcilerTimersEnabled,
  subscribeReconcilerTriggers,
  withReconcilerTriggers as wireReconcilerTriggers,
} from "@rakazo/adapters";
import type { Bus } from "@rakazo/bus";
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
  return subscribeReconcilerTriggers(await sharedBus(env), () => reconciler.reconcileOnce());
}

let bus: { env: Env; created: Promise<Bus> } | undefined;

/** One bus per process, so the in-memory driver delivers what the publishers send to the subscribers. */
async function sharedBus(env: Env): Promise<Bus> {
  if (bus?.env !== env) {
    const { createBusFromEnv } = await import("@rakazo/bus");
    bus = { env, created: Promise.resolve(createBusFromEnv(env)) };
  }
  return bus.created;
}

/**
 * `RECONCILER_MODE=scheduled`: publishes `job.enqueued` for every job enqueued through `jobs`, and
 * returns the run signals (`run.finished`, `run.lease-expired`) for the executor. Lease expiry
 * uses one-shot timers, so it needs `WAKE_SCHEDULER`; without one `reconciler.tick` finds it.
 * In the default `interval` mode `jobs` comes back unchanged and there are no signals.
 */
export async function withReconcilerTriggers<P extends JobPublisher>(
  jobs: P,
  env: Env = process.env,
): Promise<{ jobs: P; runSignals?: RunSignals }> {
  if (reconcilerTimersEnabled(env)) return { jobs };
  const [busInstance, { createWakeSchedulerFromEnv }] = await Promise.all([
    sharedBus(env),
    import("@rakazo/bus"),
  ]);
  return wireReconcilerTriggers(jobs, {
    bus: busInstance,
    createScheduler: (fire) => createWakeSchedulerFromEnv(env, fire),
    onError: (what, error) =>
      getLogger().warn(`reconciler trigger ${what} not published`, { error: String(error) }),
  });
}

/**
 * `WAKEUP_DRIVER=bus`: the job queue and its worker host over the bus (SNS -> SQS), with no
 * Graphile Worker polling and no LISTEN connection. Undefined for every other driver.
 */
export async function createBusJobQueue(env: Env = process.env) {
  if ((env.WAKEUP_DRIVER ?? "").trim().toLowerCase() !== "bus") return undefined;
  const { createBusFromEnv } = await import("@rakazo/bus");
  return new BusJobQueue(createBusFromEnv(env));
}
