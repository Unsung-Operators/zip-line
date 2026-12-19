import { dispatchBackgroundJob } from "@rakazo/adapter-kit";
import { runAsSystem } from "@rakazo/db";
import { getLogger, runCorrelatedJob } from "@rakazo/logging";
import { executorRuntime } from "./executor-runtime.js";

type QueueEvent = { Records: { messageId: string; body: string }[] };

/** The run id in a bus message: `{ id, idempotencyKey, payload: { runId } }`. */
function runIdOf(body: string): string {
  const runId = (JSON.parse(body) as { payload?: { runId?: unknown } }).payload?.runId;
  if (typeof runId !== "string" || runId === "") throw new Error("Run message has no runId");
  return runId;
}

let booted: Promise<unknown> | undefined;

/**
 * Run executor Lambda (S3, #14), bundled by `infra/cdk/scripts/build-executor-lambda.mjs`. One
 * function per size tier runs this same code; each takes `run.continue` messages from its tier's
 * queue and runs the turn with the worker's own job handlers, so a run behaves as it does on a
 * worker. A message that fails is reported back and redelivered by the queue.
 */
export async function handler(event: QueueEvent): Promise<{
  batchItemFailures: { itemIdentifier: string }[];
}> {
  // The worker's startup builds the handlers and hands them over instead of starting its job host.
  booted ??= import("../index.js");
  await booted;
  const { handlers } = await executorRuntime();
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      const runId = runIdOf(record.body);
      await runCorrelatedJob({
        name: "run.continue",
        payload: { runId },
        run: () =>
          runAsSystem("run dispatch", () =>
            dispatchBackgroundJob(handlers, "run.continue", { runId }, { onRunStarted() {} }),
          ),
      });
    } catch (error) {
      getLogger().error("lambda run failed", error, { "sqs.message_id": record.messageId });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
