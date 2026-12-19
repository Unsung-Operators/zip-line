import { dispatchBackgroundJob } from "@rakazo/adapter-kit";
import { loadSecretEnv } from "@rakazo/adapters";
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
export async function handler(
  event: QueueEvent,
  context?: { getRemainingTimeInMillis?: () => number },
): Promise<{
  batchItemFailures: { itemIdentifier: string }[];
}> {
  // CHAT_STORE_MODE=dal on DynamoDB: the Prisma-free chat turn, without the worker's startup.
  if (process.env.CHAT_STORE_MODE === "dal" && process.env.DB_BACKEND === "dynamodb") {
    return (await import("./chat-executor.js")).chatHandler(event, context);
  }
  // The worker's startup builds the handlers and hands them over instead of starting its job host.
  // It reads DATABASE_URL and the other secrets, so they are set first. A failed read is retried.
  booted ??= loadSecretEnv()
    .then(() => import("../index.js"))
    .catch((error: unknown) => {
      booted = undefined;
      throw error;
    });
  await booted;
  const { handlers, settled, beginInvocation } = await executorRuntime();
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      // A turn checkpoints and continues in a new invocation before this one runs out (S4, #15).
      if (context?.getRemainingTimeInMillis) beginInvocation(context.getRemainingTimeInMillis());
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
  // A run that handed itself back has published its continuation; the function must not end first.
  await settled();
  return { batchItemFailures };
}
