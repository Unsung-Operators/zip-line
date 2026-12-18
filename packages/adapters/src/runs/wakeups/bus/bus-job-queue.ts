import { randomUUID } from "node:crypto";
import type {
  BackgroundJob,
  BackgroundJobHandlers,
  JobPublisher,
  JobQueueOrder,
  JobTransaction,
  JobWorkerHost,
  QueuedAhead,
} from "@rakazo/adapter-kit";
import { bestEffort, runCorrelatedJob, unwrapJobPayload, wrapJobPayload } from "@rakazo/logging";
import { dispatchJob } from "../in-memory-job-queue.js";

/** The slice of `@rakazo/bus`'s `Bus` the queue needs. */
interface JobBus {
  publish(
    topic: string,
    payload: unknown,
    attributes?: Record<string, string>,
    options?: { idempotencyKey?: string; groupId?: string },
  ): Promise<unknown>;
  subscribe(
    queue: string,
    options: { topic: string; maxReceives?: number },
    handler: (message: {
      payload: unknown;
      idempotencyKey: string;
      receiveCount: number;
    }) => Promise<void>,
  ): Promise<{ stop(): Promise<void> }>;
}

const JOB_TOPIC = "job.dispatch";
const JOB_QUEUE = "job-dispatch";

/** Deliveries before a job lands in the dead-letter queue; matches the bus default. */
const MAX_RECEIVES = 5;
/** Settled message keys remembered to drop a duplicate delivery in the same process. */
const SETTLED_KEYS = 10_000;

type JobMessage = {
  name: BackgroundJob["name"];
  payload: unknown;
  replaceKey?: string;
  /** Position in this process's publish and cancel order. */
  seq: number;
  maxAttempts?: number;
};

function jobMessage(value: unknown): JobMessage {
  const message = value as Partial<JobMessage> | null;
  if (typeof message?.name !== "string" || typeof message.seq !== "number")
    throw new Error("Job message is malformed");
  return message as JobMessage;
}

/**
 * Event-driven job dispatch: `enqueue` publishes the job to the bus (SNS topic, SQS queue, Lambda
 * or worker consumer) and nothing polls or listens on Postgres.
 *
 * - Delivery is at-least-once. A duplicate delivery in this process is dropped by message key;
 *   across processes the handlers' own idempotency (leases, conditional updates) applies.
 * - A handler that throws is redelivered by the bus and, after `MAX_RECEIVES` tries, moved to the
 *   dead-letter queue. A job with a smaller `maxAttempts` is dropped once it has used them.
 * - A named queue becomes the FIFO message group, so ordering holds on a FIFO topic.
 * - Delayed jobs wait on an in-process timer (lost on restart; the reconciler recovers them).
 *   Keyed run and routine wakeups should use `WAKE_SCHEDULER` instead.
 * - Nothing here is transactional: `enqueueIn` publishes at once, and `cancel` only stops this
 *   process's delayed jobs and deliveries published before it.
 */
export class BusJobQueue implements JobPublisher, JobQueueOrder, JobWorkerHost {
  private subscription: { stop(): Promise<void> } | undefined;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  private readonly keyedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly cancelledAt = new Map<string, number>();
  private readonly settled = new Set<string>();
  private seq = 0;

  constructor(
    private readonly bus: JobBus,
    private readonly now: () => number = Date.now,
  ) {}

  async enqueue(job: BackgroundJob): Promise<void> {
    const delay = job.availableAt ? job.availableAt.getTime() - this.now() : 0;
    if (job.replaceKey) this.clearTimer(job.replaceKey);
    if (delay <= 0) return this.publish(job);
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (job.replaceKey && this.keyedTimers.get(job.replaceKey) === timer)
        this.keyedTimers.delete(job.replaceKey);
      void bestEffort("publish delayed job", this.publish(job));
    }, delay);
    this.timers.add(timer);
    if (job.replaceKey) this.keyedTimers.set(job.replaceKey, timer);
  }

  private async publish(job: BackgroundJob): Promise<void> {
    const message: JobMessage = {
      name: job.name,
      payload: wrapJobPayload(job.payload),
      replaceKey: job.replaceKey,
      seq: ++this.seq,
      maxAttempts: job.maxAttempts,
    };
    await this.bus.publish(
      JOB_TOPIC,
      message,
      { job: job.name },
      {
        idempotencyKey: `${job.replaceKey ?? job.name}:${randomUUID()}`,
        groupId: job.queueName,
      },
    );
  }

  async enqueueIn(_tx: JobTransaction, job: BackgroundJob): Promise<void> {
    await this.enqueue(job);
  }

  async enqueueManyIn(_tx: JobTransaction, jobs: readonly BackgroundJob[]): Promise<void> {
    for (const job of jobs) await this.enqueue(job);
  }

  async cancelIn(_tx: JobTransaction, key: string): Promise<void> {
    await this.cancel(key);
  }

  async cancel(key: string): Promise<void> {
    this.clearTimer(key);
    this.cancelledAt.set(key, ++this.seq);
  }

  private clearTimer(key: string): void {
    const timer = this.keyedTimers.get(key);
    if (!timer) return;
    clearTimeout(timer);
    this.timers.delete(timer);
    this.keyedTimers.delete(key);
  }

  // Queue order needs the job rows of the database queue (D6, #25); here the FIFO group orders.
  async pendingUntil(): Promise<QueuedAhead> {
    return { until: null, own: false };
  }

  async lockQueueIn(): Promise<void> {}

  async releaseFollowersIn(): Promise<void> {}

  async start(handlers: BackgroundJobHandlers): Promise<void> {
    if (this.subscription) return;
    this.subscription = await this.bus.subscribe(
      JOB_QUEUE,
      { topic: JOB_TOPIC, maxReceives: MAX_RECEIVES },
      async (delivery) => {
        if (this.settled.has(delivery.idempotencyKey)) return;
        const message = jobMessage(delivery.payload);
        const cancelled = message.replaceKey ? this.cancelledAt.get(message.replaceKey) : undefined;
        const spent =
          message.maxAttempts !== undefined && delivery.receiveCount > message.maxAttempts;
        if (!spent && (cancelled === undefined || cancelled < message.seq)) {
          const unpacked = unwrapJobPayload(message.payload);
          await runCorrelatedJob({
            name: message.name,
            payload: unpacked.payload,
            correlation: unpacked.correlation,
            run: () =>
              dispatchJob(handlers, message.name, unpacked.payload, undefined, {
                number: delivery.receiveCount,
                max: Math.min(MAX_RECEIVES, message.maxAttempts ?? MAX_RECEIVES),
              }),
          });
        }
        this.settled.add(delivery.idempotencyKey);
        if (this.settled.size > SETTLED_KEYS) {
          const [oldest] = this.settled;
          if (oldest) this.settled.delete(oldest);
        }
      },
    );
  }

  async stop(): Promise<void> {
    const subscription = this.subscription;
    this.subscription = undefined;
    await subscription?.stop();
  }

  async close(): Promise<void> {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers.clear();
    this.keyedTimers.clear();
    await this.stop();
  }
}
