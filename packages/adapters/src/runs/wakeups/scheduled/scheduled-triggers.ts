import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";

/** The slice of `@rakazo/bus`'s `Bus` the publishers need. */
export interface TriggerPublishBus {
  publish(
    topic: string,
    payload: unknown,
    attributes?: Record<string, string>,
    options?: { idempotencyKey?: string },
  ): Promise<unknown>;
}

/** The slice of `@rakazo/bus`'s `WakeScheduler` the lease watcher needs. */
interface TriggerWakeScheduler {
  schedule(timer: { key: string; at: Date; payload: unknown }): Promise<void>;
  cancel(key: string): Promise<void>;
}

/**
 * What the run code reports. Every method is best effort: a failed publish is logged by `onError`
 * and never fails the run, because `reconciler.tick` still finds whatever a lost signal described.
 */
export interface RunSignals {
  /** A run attempt ended (finished, paused, requeued or lost); reconcile what it left behind. */
  runFinished(runId: string): Promise<void>;
  /** A run's lease now lasts until `expiresAt`; if nobody renews it, `run.lease-expired` fires then. */
  leaseArmed(runId: string, expiresAt: Date): Promise<void>;
  /** The lease ended normally, so its expiry timer is not needed. */
  leaseCleared(runId: string): Promise<void>;
}

export interface ReconcilerTriggers extends RunSignals {
  /** A job was enqueued; a pass may want to look at it. Coalesced, see `throttleMs`. */
  jobEnqueued(): Promise<void>;
}

const LEASE_KEY = "run.lease-expired:";
/** Payload a lease timer carries; `triggerFromWake` turns it back into a bus message. */
type TriggerWake = { trigger: "run.lease-expired"; runId: string };

export function isTriggerWake(payload: unknown): payload is TriggerWake {
  return (payload as { trigger?: unknown } | null)?.trigger === "run.lease-expired";
}

/** Handles a fired lease timer: publishes `run.lease-expired` for that run. */
export function triggerFromWake(triggers: TriggerSink) {
  return async (envelope: { payload: unknown }) => {
    if (!isTriggerWake(envelope.payload)) throw new Error("Wake timer carried an unknown trigger");
    await triggers.leaseExpired(envelope.payload.runId);
  };
}

interface TriggerSink {
  leaseExpired(runId: string): Promise<void>;
}

export type ReconcilerTriggerOptions = {
  /**
   * `job.enqueued` is published at most once per window per process. A reconciler pass enqueues
   * jobs itself, so without this every pass would ask for the next one.
   */
  throttleMs?: number;
  /** Seconds past a lease's expiry before its timer fires, so a renewal in flight wins. */
  graceMs?: number;
  /** Lease timers; without one, `leaseArmed` does nothing and `reconciler.tick` covers expiry. */
  scheduler?: TriggerWakeScheduler;
  now?: () => number;
  onError?: (what: string, error: unknown) => void;
};

/**
 * Publishers for the `RECONCILER_MODE=scheduled` triggers. `reconciler.tick` is not here: the
 * schedule in the CDK stack publishes it.
 */
export function createReconcilerTriggers(
  bus: TriggerPublishBus,
  options: ReconcilerTriggerOptions = {},
): ReconcilerTriggers & TriggerSink {
  const { scheduler, onError = () => {} } = options;
  const throttleMs = options.throttleMs ?? 2_000;
  const graceMs = options.graceMs ?? 1_000;
  const now = options.now ?? Date.now;
  let lastJobSignal = Number.NEGATIVE_INFINITY;
  const guarded = async (what: string, work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      onError(what, error);
    }
  };
  return {
    async jobEnqueued() {
      const at = now();
      if (at - lastJobSignal < throttleMs) return;
      lastJobSignal = at;
      await guarded("job.enqueued", () => bus.publish("job.enqueued", {}));
    },
    async runFinished(runId) {
      await guarded("run.finished", () =>
        bus.publish(
          "run.finished",
          { runId },
          {},
          { idempotencyKey: `run.finished:${runId}:${now()}` },
        ),
      );
    },
    async leaseExpired(runId) {
      await guarded("run.lease-expired", () => bus.publish("run.lease-expired", { runId }));
    },
    async leaseArmed(runId, expiresAt) {
      if (!scheduler) return;
      const payload: TriggerWake = { trigger: "run.lease-expired", runId };
      await guarded("lease timer", () =>
        scheduler.schedule({
          key: `${LEASE_KEY}${runId}`,
          at: new Date(expiresAt.getTime() + graceMs),
          payload,
        }),
      );
    },
    async leaseCleared(runId) {
      if (!scheduler) return;
      await guarded("lease timer", () => scheduler.cancel(`${LEASE_KEY}${runId}`));
    },
  };
}

/**
 * Wraps a job publisher so each enqueue also signals `job.enqueued`, after the job is stored.
 * Cancels and the transactional `*In` methods pass through unchanged.
 */
export function createTriggerJobPublisher<P extends JobPublisher>(
  inner: P,
  triggers: Pick<ReconcilerTriggers, "jobEnqueued">,
): P {
  return Object.assign(Object.create(inner) as P, {
    async enqueue(job: BackgroundJob) {
      await inner.enqueue(job);
      await triggers.jobEnqueued();
    },
  });
}

/**
 * Wires the publishers for one process: `jobs` also signals `job.enqueued`, and the returned
 * `runSignals` go into the executor's deps. The caller decides whether `RECONCILER_MODE` is
 * `scheduled` first. `createScheduler` builds the lease-expiry timers from the callback a fired
 * timer should run (return undefined where `WAKE_SCHEDULER=none`).
 */
export function withReconcilerTriggers<P extends JobPublisher>(
  jobs: P,
  deps: {
    bus: TriggerPublishBus;
    createScheduler?: (
      fire: (envelope: { payload: unknown }) => Promise<void>,
    ) => TriggerWakeScheduler | undefined;
    onError?: (what: string, error: unknown) => void;
  },
): { jobs: P; runSignals: RunSignals } {
  // A fired timer only runs after the triggers exist, so the callback can read them lazily.
  let triggers: (ReconcilerTriggers & TriggerSink) | undefined;
  const scheduler = deps.createScheduler?.(async (envelope) => {
    if (triggers) await triggerFromWake(triggers)(envelope);
  });
  triggers = createReconcilerTriggers(deps.bus, { scheduler, onError: deps.onError });
  return { jobs: createTriggerJobPublisher(jobs, triggers), runSignals: triggers };
}
