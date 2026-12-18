import type { JobPublisher } from "@rakazo/adapter-kit";
import type { RunSignals } from "@rakazo/adapters";
import {
  reconcilerTimersEnabled,
  subscribeReconcilerTriggers,
  withReconcilerTriggers,
} from "@rakazo/adapters";
import type { Bus } from "@rakazo/bus";
import { createBusFromEnv, createWakeSchedulerFromEnv } from "@rakazo/bus";
import { getLogger } from "@rakazo/logging";

type Env = Record<string, string | undefined>;

export type ReconcilerMode = {
  /** `jobs`, signalling `job.enqueued` with `RECONCILER_MODE=scheduled`. */
  jobs: JobPublisher;
  /** For the run executor's deps; absent unless `RECONCILER_MODE=scheduled`. */
  runSignals?: RunSignals;
  /**
   * Starts the reconciler the way `RECONCILER_MODE` says: the in-process interval by default, or
   * one pass per bus trigger when `scheduled`. Returns what stops it.
   */
  start(reconciler: {
    start(): void;
    reconcileOnce(): Promise<void>;
  }): Promise<{ stop(): Promise<void> }>;
};

/** The API's side of `RECONCILER_MODE`: trigger publishers plus the reconciler start. */
export function createReconcilerMode<P extends JobPublisher>(
  jobs: P,
  env: Env = process.env,
  createBus: (env: Env) => Bus = createBusFromEnv,
): ReconcilerMode & { jobs: P } {
  if (reconcilerTimersEnabled(env)) {
    return {
      jobs,
      async start(reconciler) {
        reconciler.start();
        return { stop: async () => {} };
      },
    };
  }
  // One bus for publishers and subscribers, so the in-memory driver connects them.
  const bus = createBus(env);
  const wired = withReconcilerTriggers(jobs, {
    bus,
    createScheduler: (fire) => createWakeSchedulerFromEnv(env, fire),
    onError: (what, error) =>
      getLogger().warn(`reconciler trigger ${what} not published`, { error: String(error) }),
  });
  return {
    jobs: wired.jobs,
    runSignals: wired.runSignals,
    start: (reconciler) =>
      subscribeReconcilerTriggers(bus, () => reconciler.reconcileOnce(), "api-reconciler"),
  };
}
