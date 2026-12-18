import type { BackgroundJob, BackgroundJobName, JobPublisher } from "@rakazo/adapter-kit";

/** The slice of `@rakazo/bus`'s `WakeScheduler` the publisher needs. */
interface JobWakeScheduler {
  schedule(timer: { key: string; at: Date; payload: unknown }): Promise<void>;
  cancel(key: string): Promise<void>;
}

/** Jobs that wait for a time, which a one-shot timer can hold instead of a database row. */
const TIMED_JOBS: ReadonlySet<BackgroundJobName> = new Set(["run.continue", "routine.wakeup"]);

/**
 * Wraps a job publisher so a keyed run wakeup or routine wakeup due in the future becomes one
 * one-shot timer created now and deleted when the job is cancelled. When the timer fires, its
 * handler enqueues the carried job with no `availableAt`. Every other job, and the
 * transactional `*In` methods, go to the wrapped publisher unchanged.
 */
export function createTimerJobPublisher<P extends JobPublisher>(
  inner: P,
  scheduler: JobWakeScheduler,
  now: () => Date = () => new Date(),
): P {
  const timed = (job: BackgroundJob) =>
    TIMED_JOBS.has(job.name) &&
    job.replaceKey !== undefined &&
    job.availableAt !== undefined &&
    job.availableAt.getTime() > now().getTime();
  // Inherit from `inner` so a wrapped publisher keeps its other methods (such as queue order).
  return Object.assign(Object.create(inner) as P, {
    async enqueue(job: BackgroundJob) {
      if (!timed(job) || !job.replaceKey || !job.availableAt) return inner.enqueue(job);
      const { availableAt, ...due } = job;
      await scheduler.schedule({ key: job.replaceKey, at: availableAt, payload: due });
    },
    async cancel(key: string) {
      await scheduler.cancel(key);
      await inner.cancel(key);
    },
  });
}

function isTimedJob(value: unknown): value is BackgroundJob {
  const name = (value as { name?: unknown } | null)?.name;
  return typeof name === "string" && TIMED_JOBS.has(name as BackgroundJobName);
}

/** Handles a fired timer: puts the carried job on the queue to run now. */
export function jobFromWake(inner: Pick<JobPublisher, "enqueue">) {
  return async (envelope: { payload: unknown }) => {
    if (!isTimedJob(envelope.payload)) throw new Error("Wake timer carried an unknown job");
    await inner.enqueue(envelope.payload);
  };
}
