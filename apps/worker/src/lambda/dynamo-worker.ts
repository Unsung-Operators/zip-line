import { randomUUID } from "node:crypto";
import { createDynamoWorker, loadSecretEnv } from "@rakazo/adapters";
import { createBusFromEnv } from "@rakazo/bus";
import { deploymentRunSize } from "@rakazo/contracts";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  createDynamoRunSweeper,
  createDynamoThreadEvents,
  MAIN_CHAT_STORE,
  MESSAGE_STORE,
  ROUTINE_STORE,
  RUN_LEASE_STORE,
  RUN_RECORD_STORE,
  SUB_THREAD_STORE,
} from "@rakazo/dal";
import { getLogger } from "@rakazo/logging";

type SqsRecord = { messageId: string; body: string; eventSourceARN?: string };
type QueueEvent = { Records: SqsRecord[] };
type Env = Record<string, string | undefined>;

/** What a record asks of the worker, judged by its queue first and its body second. */
type Work =
  | { kind: "reconcile" }
  | { kind: "run"; spaceId: string; runId: string }
  | { kind: "routine"; spaceId: string; routineId: string; scheduledFor: string }
  | { kind: "ignore"; reason: string };

const str = (value: unknown) => (typeof value === "string" && value !== "" ? value : undefined);

/**
 * The queue names come from the stack: `<stage>-reconcile` takes every reconciliation trigger,
 * `-fanout` carries realtime messages nothing on DynamoDB consumes, `-jobs` and `-wakeups` carry
 * jobs, either as the bus envelope `{ payload: { name, payload } }` or as the envelope a fired
 * timer sends (`{ key, dueAt, payload: { name, payload } }`): both hold the job in `payload`.
 */
export function workOf(record: SqsRecord): Work {
  const queue = record.eventSourceARN?.split(":").at(-1) ?? "";
  if (queue.endsWith("-reconcile")) return { kind: "reconcile" };
  if (queue.endsWith("-fanout")) return { kind: "ignore", reason: "realtime fan-out" };
  const body = JSON.parse(record.body) as { payload?: { name?: unknown; payload?: unknown } };
  const job = body.payload;
  const name = str(job?.name);
  const inner = job?.payload;
  const payload: Record<string, unknown> =
    typeof inner === "object" && inner !== null ? { ...inner } : {};
  if (name === "run.continue") {
    const [spaceId, runId] = [str(payload.spaceId), str(payload.runId)];
    return spaceId && runId
      ? { kind: "run", spaceId, runId }
      : { kind: "ignore", reason: "run.continue without a space and run" };
  }
  if (name === "routine.wakeup") {
    const [spaceId, routineId, scheduledFor] = [
      str(payload.spaceId),
      str(payload.routineId),
      str(payload.scheduledFor),
    ];
    return spaceId && routineId && scheduledFor
      ? { kind: "routine", spaceId, routineId, scheduledFor }
      : { kind: "ignore", reason: "routine.wakeup without a space, routine and time" };
  }
  return { kind: "ignore", reason: `job ${name ?? "(none)"} is not handled on DynamoDB` };
}

/** `run.continue` on the bus, to the queue of the run's size tier, as the API publishes it. */
function busRunStarter(env: Env) {
  let bus: ReturnType<typeof createBusFromEnv> | undefined;
  return async (run: { spaceId: string; runId: string; size?: string }) => {
    bus ??= createBusFromEnv(env);
    await bus.publish(
      "bus",
      { spaceId: run.spaceId, runId: run.runId },
      { kind: "run.continue", size: run.size ?? deploymentRunSize(env) },
      { idempotencyKey: `run:${run.runId}:${randomUUID()}` },
    );
  };
}

async function build(env: Env) {
  const dal = await createDalFromEnv({ env });
  if (dal.backend !== "dynamodb") throw new Error("The DynamoDB worker needs DB_BACKEND=dynamodb");
  const handle = await createDynamoHandle(env);
  const events = createDynamoThreadEvents({
    handle,
    messages: dal.store(MESSAGE_STORE),
    runs: dal.store(RUN_RECORD_STORE),
    leases: dal.store(RUN_LEASE_STORE),
  });
  return createDynamoWorker({
    sweeper: createDynamoRunSweeper(handle),
    runs: dal.store(RUN_RECORD_STORE),
    routines: dal.store(ROUTINE_STORE),
    bots: dal.store(BOT_STORE),
    mainChats: dal.store(MAIN_CHAT_STORE),
    subThreads: dal.store(SUB_THREAD_STORE),
    events,
    startRun: busRunStarter(env),
  });
}

let worker: ReturnType<typeof build> | undefined;

/**
 * The `-worker` Lambda of a DynamoDB-only deployment (`ZIPLINE_WORKER=dynamodb`). It takes the jobs,
 * wakeups, fanout and reconcile queues: a reconciliation trigger runs one pass (overdue runs
 * back to an executor, due routines started), a timer or job for a run or a routine does that
 * one thing. Anything else is logged and dropped. A message that fails is reported back and
 * redelivered by the queue.
 */
export async function handler(
  event: QueueEvent,
): Promise<{ batchItemFailures: { itemIdentifier: string }[] }> {
  await loadSecretEnv();
  worker ??= build(process.env).catch((error: unknown) => {
    worker = undefined;
    throw error;
  });
  const current = await worker;
  const log = getLogger();
  const batchItemFailures: { itemIdentifier: string }[] = [];
  let passed = false;
  for (const record of event.Records) {
    try {
      const work = workOf(record);
      if (work.kind === "ignore") {
        log.warn("dynamo worker dropped a message", { reason: work.reason });
      } else if (work.kind === "run") {
        await current.handOver(work);
      } else if (work.kind === "routine") {
        await current.wakeRoutine(work);
      } else if (!passed) {
        // One pass answers every trigger in the batch.
        passed = true;
        const result = await current.reconcile();
        log.info("dynamo worker reconciled", result);
        if (result.failures > 0) throw new Error(`${result.failures} items failed in the pass`);
      }
    } catch (error) {
      log.error("dynamo worker message failed", error, { "sqs.message_id": record.messageId });
      batchItemFailures.push({ itemIdentifier: record.messageId });
    }
  }
  return { batchItemFailures };
}
