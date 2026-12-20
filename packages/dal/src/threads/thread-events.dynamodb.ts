import { randomUUID } from "node:crypto";
import { splitToolHistory } from "@rakazo/core";
import type { AppendEventInput, FinalizeRunInput, ThreadEvents } from "@rakazo/db";
import { completedRunBlocks, isRunResponse, RunHistoryWriteError } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { MessageStore } from "../messages/message-store.js";
import { DuplicateClientNonceError } from "../messages/message-store.js";
import type { RunLeaseStore } from "../runs/run-lease-store.js";
import type { RunRecordStore } from "../runs/run-record-store.js";

/**
 * `ThreadEvents` for a DynamoDB-only chat turn (D1/D2, epic #1): send a message, append the run's
 * events, finalize the run with its reply, and follow the event log. It composes the message,
 * run-record and run-lease stores, so it holds no state of its own besides the event log and the
 * task item and a thread-to-space pointer (`SYS#ThreadSpace#<thread>`, written by the first send) that `follow` needs because it is given no space.
 *
 * Key design. Events live in the thread's partition (`pk = T#<space>#Thread#<thread>`, the same one
 * `MessageStore` uses), `sk = Evt#<seq, 10 digits>`. The thread item (`sk = #`) carries
 * `nextEventSeq`, next to `nextMessageSeq`. An append is one transaction: the counter moves from the
 * value just read, the event is put, and, for a run's event, the run item is checked in the same
 * write, so a run that was cancelled or re-leased writes nothing. A lost race reads the counter
 * again. Tasks are `T#<space>#Task#<id>` items. `follow` polls the log by sequence.
 *
 * Not covered, and each throws a clear error or does nothing instead of guessing: steering a run that
 * is already working, clearing a thread, user input and takeover pauses, run attempts, routine
 * items, and the transient-event cleanup at finalize. A second message to a bot that still has an
 * active run is refused rather than silently dropped.
 */
const MAX_ATTEMPTS = 8;
const FOLLOW_POLL_MS = 500;
const ACTIVE = ["queued", "leased", "running", "waiting_input", "waiting_takeover"] as const;

type Item = Record<string, unknown>;
type ProductEvent = Awaited<ReturnType<ThreadEvents["append"]>>;

/** Raised for a chat feature the DynamoDB turn does not carry yet. */
export class DynamoChatUnsupportedError extends Error {
  override readonly name = "DynamoChatUnsupportedError";
  constructor(what: string) {
    super(`${what} is not supported on DynamoDB yet`);
  }
}

const pad = (n: number) => String(n).padStart(10, "0");
const eventSk = (seq: number) => `Evt#${pad(seq)}`;
const isCode = (error: unknown, name: string) => (error as { name?: string }).name === name;

function toEvent(item: Item): ProductEvent {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    threadId: String(item.threadId),
    botId: String(item.botId),
    seq: Number(item.seq),
    type: item.type as ProductEvent["type"],
    ...(typeof item.runId === "string" ? { runId: item.runId } : {}),
    createdAt: new Date(Number(item.createdAt)).toISOString(),
    payload: (item.payload ?? {}) as ProductEvent["payload"],
  } as ProductEvent;
}

type DynamoThreadEventsDeps = {
  readonly handle: DynamoHandle;
  readonly messages: MessageStore;
  readonly runs: RunRecordStore;
  readonly leases: RunLeaseStore;
};

type SendInput = Omit<Parameters<ThreadEvents["sendUserMessage"]>[0], "trigger"> & {
  trigger: string;
  /** The routine the run belongs to; it counts as busy while the run is not finished. */
  routineId?: string;
};

/** What a routine firing sends: a message that starts a run owned by the routine. */
export type RoutineMessageInput = Omit<
  Parameters<ThreadEvents["sendUserMessage"]>[0],
  "trigger" | "claim" | "crossSpaceSenderBotId" | "linkMessageToRun"
> & { routineId: string };

export type DynamoThreadEvents = ThreadEvents & {
  /** Sends a routine's prompt (trigger `routine`) and starts its run, idempotent per `clientNonce`. */
  sendRoutineMessage: (input: RoutineMessageInput) => ReturnType<ThreadEvents["sendUserMessage"]>;
};

export function createDynamoThreadEvents(deps: DynamoThreadEventsDeps): DynamoThreadEvents {
  const { handle, messages, runs, leases } = deps;
  const threadKey = (spaceId: string, threadId: string) => ({
    pk: tenantKey(spaceId, "Thread", threadId),
    sk: SELF_SORT_KEY,
  });
  const runKey = (spaceId: string, runId: string) => ({
    pk: tenantKey(spaceId, "Run", runId),
    sk: SELF_SORT_KEY,
  });

  async function append(
    input: AppendEventInput,
  ): Promise<ProductEvent & { firstResponse: boolean }> {
    const { GetCommand, TransactWriteCommand, UpdateCommand } = await import(
      "@aws-sdk/lib-dynamodb"
    );
    const { runId, lease } = input;
    if (input.type === "run.cancelled" && !runId) throw new RunHistoryWriteError();
    const activity =
      input.type === "thread.meta" &&
      typeof input.payload.activity === "object" &&
      input.payload.activity !== null &&
      "thinking" in input.payload.activity;
    if (activity && (!runId || !lease)) throw new RunHistoryWriteError();
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      const { Item: header } = await handle.doc.send(
        new GetCommand({
          TableName: handle.table,
          Key: threadKey(input.spaceId, input.threadId),
          ConsistentRead: true,
        }),
      );
      if (!header) {
        if (runId) throw new RunHistoryWriteError();
        throw new Error("Thread not found");
      }
      const seq = typeof header.nextEventSeq === "number" ? header.nextEventSeq : 0;
      const createdAt = Date.now();
      const event: Item = {
        pk: header.pk,
        sk: eventSk(seq),
        entity: "ThreadEvent",
        v: 1,
        id: randomUUID().replaceAll("-", ""),
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        seq,
        type: input.type,
        payload: input.payload,
        createdAt,
        ...(runId ? { runId } : {}),
      };
      const items: unknown[] = [
        {
          Update: {
            TableName: handle.table,
            Key: threadKey(input.spaceId, input.threadId),
            UpdateExpression: "SET #n = :next",
            ConditionExpression:
              header.nextEventSeq === undefined
                ? "attribute_exists(pk) AND attribute_not_exists(#n)"
                : "#n = :seen",
            ExpressionAttributeNames: { "#n": "nextEventSeq" },
            ExpressionAttributeValues: {
              ":next": seq + 1,
              ...(header.nextEventSeq === undefined ? {} : { ":seen": seq }),
            },
          },
        },
        {
          Put: {
            TableName: handle.table,
            Item: event,
            ConditionExpression: "attribute_not_exists(pk)",
          },
        },
      ];
      if (runId) {
        const conditions: string[] = [];
        const values: Record<string, unknown> = {};
        if (input.type === "run.cancelled") {
          conditions.push("#s = :cancelled");
          values[":cancelled"] = "cancelled";
        } else {
          if (!input.allowCancelledRun) {
            conditions.push("#s <> :cancelled");
            values[":cancelled"] = "cancelled";
          }
          if (lease) {
            conditions.push("#f = :fence AND (attribute_not_exists(#o) OR #o = :owner)");
            values[":fence"] = lease.fence;
            values[":owner"] = lease.owner;
          }
          if (activity) {
            conditions.push("#s = :running AND #o = :owner");
            values[":running"] = "running";
            values[":owner"] = lease?.owner;
          }
        }
        const expression = ["attribute_exists(pk)", ...conditions].join(" AND ");
        // DynamoDB rejects a request that names or values something its expression never uses.
        const names = Object.fromEntries(
          Object.entries({ "#s": "status", "#f": "fence", "#o": "leaseOwner" }).filter(([alias]) =>
            expression.includes(alias),
          ),
        );
        items.push({
          ConditionCheck: {
            TableName: handle.table,
            Key: runKey(input.spaceId, runId),
            ConditionExpression: expression,
            ...(Object.keys(names).length > 0 ? { ExpressionAttributeNames: names } : {}),
            ...(Object.keys(values).length > 0 ? { ExpressionAttributeValues: values } : {}),
          },
        });
      }
      try {
        await handle.doc.send(new TransactWriteCommand({ TransactItems: items as never }));
      } catch (error) {
        if (!isCode(error, "TransactionCanceledException")) throw error;
        const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> })
          .CancellationReasons;
        // The run check is the third item; a failed counter or put means a lost race: read again.
        if (runId && reasons?.[2]?.Code === "ConditionalCheckFailed") {
          throw new RunHistoryWriteError();
        }
        continue;
      }
      let firstResponse = false;
      if (runId && isRunResponse(input.type, input.payload)) {
        try {
          await handle.doc.send(
            new UpdateCommand({
              TableName: handle.table,
              Key: runKey(input.spaceId, runId),
              UpdateExpression: "SET firstResponseAt = :at",
              ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(firstResponseAt)",
              ExpressionAttributeValues: { ":at": createdAt },
            }),
          );
          firstResponse = true;
        } catch (error) {
          if (!isCode(error, "ConditionalCheckFailedException")) throw error;
        }
      }
      return { ...toEvent(event), firstResponse };
    }
    throw new Error(`Could not append to thread ${input.threadId} after ${MAX_ATTEMPTS} attempts.`);
  }

  async function eventsAfter(spaceId: string, threadId: string, cursor: number, limit: number) {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const page = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :from AND :to",
        ExpressionAttributeValues: {
          ":pk": tenantKey(spaceId, "Thread", threadId),
          ":from": eventSk(Math.max(cursor + 1, 0)),
          ":to": eventSk(9_999_999_999),
        },
        ConsistentRead: true,
        Limit: limit,
      }),
    );
    return (page.Items ?? []).map(toEvent);
  }

  const send = async (input: SendInput): ReturnType<ThreadEvents["sendUserMessage"]> => {
    if (input.claim) throw new DynamoChatUnsupportedError("A send claim");
    if (input.crossSpaceSenderBotId) throw new DynamoChatUnsupportedError("A cross-space send");
    if (input.linkMessageToRun)
      throw new DynamoChatUnsupportedError("Linking a message to its run");
    const thread = { threadId: input.threadId, spaceId: input.spaceId };
    const createRun = input.createRun !== false;

    // A repeated send finds its message by nonce and carries on from where the first stopped.
    let message = input.clientNonce
      ? await messages.findByClientNonce(thread, input.clientNonce)
      : undefined;
    const replayed = message !== undefined;
    if (!message) {
      if (createRun && !input.allowParallelRun) {
        const active = await runs.listByThread({
          spaceId: input.spaceId,
          threadId: input.threadId,
          statuses: ACTIVE,
          limit: 1,
        });
        if (active.some((run) => run.botId === input.botId)) {
          throw new DynamoChatUnsupportedError("Steering a run that is already working");
        }
      }
      try {
        message = await messages.append(thread, {
          role: "user",
          blocks: input.blocks as never,
          ...(input.authorUserId ? { authorUserId: input.authorUserId } : {}),
          ...(input.clientNonce ? { clientNonce: input.clientNonce } : {}),
        });
      } catch (error) {
        if (!(error instanceof DuplicateClientNonceError)) throw error;
        message = await messages.findByClientNonce(thread, error.clientNonce);
        if (!message) throw error;
      }
    }

    {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: {
            pk: `SYS#ThreadSpace#${input.threadId}`,
            sk: SELF_SORT_KEY,
            entity: "ThreadSpace",
            spaceId: input.spaceId,
          },
        }),
      );
    }
    let taskId: string | null = null;
    let runId: string | null = null;
    if (createRun) {
      const sourceNonce = `send:${message.id}`;
      const existing = await runs.getByNonce({ spaceId: input.spaceId, clientNonce: sourceNonce });
      if (existing) {
        taskId = existing.taskId;
        runId = existing.id;
      } else {
        const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
        taskId = randomUUID().replaceAll("-", "");
        await handle.doc.send(
          new PutCommand({
            TableName: handle.table,
            Item: {
              pk: tenantKey(input.spaceId, "Task", taskId),
              sk: SELF_SORT_KEY,
              entity: "Task",
              v: 1,
              id: taskId,
              botId: input.botId,
              threadId: input.threadId,
              userId: input.userId,
              prompt: input.prompt,
              status: "queued",
              createdAt: Date.now(),
            },
          }),
        );
        const created = await runs.create({
          spaceId: input.spaceId,
          runId: randomUUID().replaceAll("-", ""),
          botId: input.botId,
          threadId: input.threadId,
          taskId,
          userId: input.userId,
          trigger: input.trigger,
          ...(input.routineId ? { routineId: input.routineId } : {}),
          clientNonce: sourceNonce,
          sourceMessageId: message.id,
          ...(input.runSize ? { runSize: input.runSize } : {}),
          ...(input.modelPin
            ? {
                modelProvider: input.modelPin.modelProvider,
                modelId: input.modelPin.modelId,
                ...(input.modelPin.thinkingLevel
                  ? { thinkingLevel: input.modelPin.thinkingLevel }
                  : {}),
                modelPinned: true,
              }
            : {}),
        });
        taskId = created.run.taskId;
        runId = created.run.id;
      }
    }
    if (!replayed) {
      await append({
        spaceId: input.spaceId,
        threadId: input.threadId,
        botId: input.botId,
        type: "thread.message.created",
        ...(runId ? { runId } : {}),
        payload: { messageId: message.id, role: "user", blocks: input.blocks },
      });
    }
    return { messageId: message.id, seq: message.seq, taskId, runId };
  };

  const sendUserMessage: ThreadEvents["sendUserMessage"] = (input) => send(input);

  const finalizeRun: ThreadEvents["finalizeRun"] = async (input: FinalizeRunInput) => {
    const ref = { spaceId: input.spaceId, runId: input.runId };
    const lease = await leases.get(ref);
    if (
      lease?.status !== "running" ||
      lease.leaseOwner !== input.leaseOwner ||
      lease.fence !== input.leaseFence
    ) {
      return false;
    }
    const record = await runs.get(ref);
    if (!record || record.threadId !== input.threadId || record.taskId !== input.taskId) {
      return false;
    }
    const now = new Date();
    const thread = { threadId: input.threadId, spaceId: input.spaceId };
    const { blocks: replyBlocks } = splitToolHistory(
      input.outcome === "completed"
        ? completedRunBlocks(input.blocks, record.startedAt, now)
        : (input.partialReply ?? []),
    );
    // One reply per run: a retried finalize finds the first one by its nonce.
    let messageId: string | undefined;
    if (replyBlocks.length > 0) {
      const nonce = `reply:${input.runId}`;
      let message = await messages.findByClientNonce(thread, nonce);
      if (!message) {
        try {
          message = await messages.append(thread, {
            role: "bot",
            blocks: replyBlocks as never,
            botId: input.botId,
            runId: input.runId,
            clientNonce: nonce,
          });
        } catch (error) {
          if (!(error instanceof DuplicateClientNonceError)) throw error;
          message = await messages.findByClientNonce(thread, nonce);
        }
      }
      messageId = message?.id;
    }
    const released = await leases.release(
      ref,
      { workerId: input.leaseOwner, fence: input.leaseFence },
      { status: input.outcome },
    );
    if (!released) return false;
    await runs.update(ref, {
      completedAt: now,
      error: input.outcome === "failed" ? input.error : null,
    });
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    await handle.doc
      .send(
        new UpdateCommand({
          TableName: handle.table,
          Key: { pk: tenantKey(input.spaceId, "Task", input.taskId), sk: SELF_SORT_KEY },
          UpdateExpression: "SET #s = :s",
          ConditionExpression: "attribute_exists(pk)",
          ExpressionAttributeNames: { "#s": "status" },
          ExpressionAttributeValues: { ":s": input.outcome },
        }),
      )
      .catch((error: unknown) => {
        if (!isCode(error, "ConditionalCheckFailedException")) throw error;
      });
    const base = {
      spaceId: input.spaceId,
      threadId: input.threadId,
      botId: input.botId,
      runId: input.runId,
      allowCancelledRun: true,
    };
    if (messageId) {
      await append({
        ...base,
        type: "thread.message.created",
        payload: { messageId, role: "bot", blocks: replyBlocks },
      });
    }
    await append({
      ...base,
      type: input.outcome === "completed" ? "run.completed" : "run.failed",
      payload: input.outcome === "completed" ? {} : { error: input.error },
    });
    return { continuationRunId: null, ...(messageId ? { messageId } : {}) };
  };

  /** The space of a thread, from the pointer `sendUserMessage` writes; undefined before the first send. */
  async function spaceOf(threadId: string): Promise<string | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const { Item } = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: `SYS#ThreadSpace#${threadId}`, sk: SELF_SORT_KEY },
        ConsistentRead: true,
      }),
    );
    return typeof Item?.spaceId === "string" ? Item.spaceId : undefined;
  }

  const sleep = (ms: number, signal?: AbortSignal) =>
    new Promise<void>((resolve) => {
      const timer = setTimeout(resolve, ms);
      signal?.addEventListener(
        "abort",
        () => {
          clearTimeout(timer);
          resolve();
        },
        { once: true },
      );
    });

  /** Events after `cursor`, polling the log until the caller aborts. */
  async function* follow(
    threadId: string,
    cursor: number,
    signal?: AbortSignal,
  ): AsyncGenerator<ProductEvent> {
    let seen = cursor;
    let spaceId: string | undefined;
    while (!signal?.aborted) {
      spaceId ??= await spaceOf(threadId);
      const batch = spaceId ? await eventsAfter(spaceId, threadId, seen, 100) : [];
      for (const event of batch) {
        seen = event.seq;
        yield event;
      }
      if (batch.length === 0) await sleep(FOLLOW_POLL_MS, signal);
    }
  }

  const unsupported = (what: string) => () => {
    throw new DynamoChatUnsupportedError(what);
  };

  return {
    append: async (input) => {
      const { firstResponse: _first, ...event } = await append(input);
      return event as ProductEvent;
    },
    sendUserMessage,
    finalizeRun,
    follow,
    notify: async () => {},
    claimSteering: async () => [],
    answerRunInput: async () => false,
    pauseRunForInput: async () => false,
    clearThread: unsupported("Clearing a thread"),
    answerTakeoverRequest: async () => false,
    draftRecordingsOfLease: async () => [],
    releaseUserControl: async () => false,
    pauseRunForTakeover: unsupported("A takeover pause"),
    sendRoutineMessage: (input) => send({ ...input, trigger: "routine" }),
  } as DynamoThreadEvents;
}
