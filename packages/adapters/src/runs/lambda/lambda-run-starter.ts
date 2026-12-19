import { randomUUID } from "node:crypto";
import { deploymentRunSize, lambdaExecutorEnabled } from "@rakazo/contracts";
import type { PrismaClient } from "@rakazo/db";
import { assignRunSize } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";
import { RunStarter } from "../wakeups/run-wakeup.js";

/** The slice of `@rakazo/bus`'s `Bus` the starter publishes with. */
interface RunBus {
  publish(
    topic: string,
    payload: unknown,
    attributes?: Record<string, string>,
    options?: { idempotencyKey?: string },
  ): Promise<unknown>;
}

/** The bus topic the serverless stack fans out to the executor queues (prefixed by `BUS_NAME_PREFIX`). */
const RUN_TOPIC = "bus";

/**
 * `RUN_EXECUTOR=lambda`: a run that becomes due is not started in this process. Its size is picked
 * (webhook call, thread, bot, deployment default) and recorded on the run, then `run.continue` is
 * published with a `size` attribute so the executor function of that tier takes it from its queue.
 *
 * A run due later is left to the wake scheduler or the reconciler: the durable `wakeAt` already
 * holds it, and an in-process timer would die with a Lambda. A failed publish is logged; the run
 * row is durable and recovery starts a run whose message was lost.
 */
class LambdaRunStarter extends RunStarter {
  /** Publishes still in flight: a function must not end before they finish. */
  private readonly pending = new Set<Promise<void>>();

  constructor(
    realtime: ConstructorParameters<typeof RunStarter>[0],
    options: ConstructorParameters<typeof RunStarter>[1],
    private readonly lambda: {
      prisma: PrismaClient;
      bus: RunBus;
      env: Record<string, string | undefined>;
    },
  ) {
    super(realtime, options);
  }

  override start(runId: string, at?: Date): void {
    if (at && at.getTime() > Date.now()) return;
    this.track(this.dispatch(runId));
  }

  override take(runId: string): void {
    this.track(this.dispatch(runId));
  }

  /** Resolves once every publish started so far has finished (they never reject). */
  async settled(): Promise<void> {
    while (this.pending.size > 0) await Promise.all([...this.pending]);
  }

  private track(dispatch: Promise<void>): void {
    this.pending.add(dispatch);
    void dispatch.finally(() => this.pending.delete(dispatch));
  }

  private async dispatch(runId: string): Promise<void> {
    try {
      const size = await assignRunSize(
        this.lambda.prisma,
        runId,
        deploymentRunSize(this.lambda.env),
      );
      if (!size) return;
      await this.lambda.bus.publish(
        RUN_TOPIC,
        { runId },
        { kind: "run.continue", size },
        { idempotencyKey: `run:${runId}:${randomUUID()}` },
      );
    } catch (error) {
      getLogger().error("lambda run dispatch failed", error, { "run.id": runId });
    }
  }
}

/** The run starter of a process: in-process as always, or the Lambda dispatcher with `RUN_EXECUTOR=lambda`. */
export function createRunStarter(
  realtime: ConstructorParameters<typeof RunStarter>[0],
  options: ConstructorParameters<typeof RunStarter>[1],
  lambda: {
    prisma: PrismaClient;
    /** Called only when the Lambda executor is on, so the AWS bus is never built otherwise. */
    bus: () => RunBus;
    env: Record<string, string | undefined>;
  },
): RunStarter {
  if (!lambdaExecutorEnabled(lambda.env)) return new RunStarter(realtime, options);
  return new LambdaRunStarter(realtime, options, { ...lambda, bus: lambda.bus() });
}

/**
 * Waits for the publishes a Lambda starter began, such as the continuation a run handed back
 * before its function ended. A no-op for the in-process starter.
 */
export async function settleRunDispatches(starter: RunStarter): Promise<void> {
  if (starter instanceof LambdaRunStarter) await starter.settled();
}
