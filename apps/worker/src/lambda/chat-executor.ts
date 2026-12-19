import { createDynamoChat, loadSecretEnv, PiAgentRuntime } from "@rakazo/adapters";
import { getLogger } from "@rakazo/logging";

type QueueEvent = { Records: { messageId: string; body: string }[] };

/** The run in a bus message: `{ payload: { runId, spaceId } }`, as the DynamoDB chat API publishes it. */
function runOf(body: string): { spaceId: string; runId: string } {
  const payload = (JSON.parse(body) as { payload?: { runId?: unknown; spaceId?: unknown } })
    .payload;
  if (typeof payload?.runId !== "string" || typeof payload.spaceId !== "string") {
    throw new Error("Run message has no runId and spaceId");
  }
  return { spaceId: payload.spaceId, runId: payload.runId };
}

let chat: ReturnType<typeof createDynamoChat> | undefined;

/**
 * The executor Lambda of a DynamoDB-only deployment (`CHAT_STORE_MODE=dal`): it takes `run.continue`
 * messages and runs each chat turn on the DynamoDB stores, with no worker startup and no PostgreSQL.
 * A turn that cannot finish is recorded as failed; a message that throws is redelivered by the queue.
 */
export async function chatHandler(
  event: QueueEvent,
  context?: { getRemainingTimeInMillis?: () => number },
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  await loadSecretEnv();
  chat ??= createDynamoChat(new PiAgentRuntime({ sessionRoot: "/tmp/pi-sessions" })).catch(
    (error: unknown) => {
      chat = undefined;
      throw error;
    },
  );
  const { runTurn } = await chat;
  const batchItemFailures: { itemIdentifier: string }[] = [];
  for (const record of event.Records) {
    try {
      // Ends the turn a little before the function would be cut off, so the run is recorded failed.
      const left = context?.getRemainingTimeInMillis?.();
      const signal =
        left === undefined ? undefined : AbortSignal.timeout(Math.max(left - 10_000, 1000));
      await runTurn(runOf(record.body), signal);
    } catch (error) {
      getLogger().error("dynamo chat run failed", error, { "sqs.message_id": record.messageId });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
