import { randomUUID } from "node:crypto";
import { RunHistoryWriteError } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMessageStore } from "../messages/message-store.dynamodb.js";
import { createDynamoRunLeaseStore } from "../runs/run-lease-store.dynamodb.js";
import { createDynamoRunRecordStore } from "../runs/run-record-store.dynamodb.js";
import { createDynamoMainChatStore } from "./main-chat-store.dynamodb.js";
import { createDynamoThreadEvents } from "./thread-events.dynamodb.js";

const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

async function setup() {
  const handle = await createTestHandle();
  const spaceId = id("space");
  const userId = id("user");
  const botId = id("bot");
  const chat = await createDynamoMainChatStore(handle).createBotChat({
    spaceId,
    userId,
    botId,
    name: "Ada",
  });
  const messages = createDynamoMessageStore(handle);
  const runs = createDynamoRunRecordStore(handle);
  const leases = createDynamoRunLeaseStore(handle);
  const events = createDynamoThreadEvents({ handle, messages, runs, leases });
  const send = (extra: Record<string, unknown> = {}) =>
    events.sendUserMessage({
      spaceId,
      threadId: chat.id,
      botId,
      userId,
      authorUserId: userId,
      blocks: [{ kind: "text", text: "hello" }],
      prompt: "hello",
      trigger: "user",
      ...extra,
    });
  return {
    handle,
    spaceId,
    userId,
    botId,
    threadId: chat.id,
    messages,
    runs,
    leases,
    events,
    send,
  };
}

describe.skipIf(!dynamoTestEndpoint)("ThreadEvents dynamodb: a chat turn", () => {
  it("sends a message, runs it, persists the reply and follows the events", async () => {
    const t = await setup();
    const sent = await t.send({ clientNonce: "n1" });
    expect(sent.runId).toBeTruthy();
    expect(sent.taskId).toBeTruthy();
    const ref = { spaceId: t.spaceId, runId: sent.runId as string };
    const claim = await t.leases.claim(ref, { workerId: "w1", now: new Date(), leaseMs: 60_000 });
    expect(claim).toEqual({ fence: 1 });
    expect(await t.leases.start(ref, { workerId: "w1", fence: 1 })).toBe(true);
    await t.events.append({
      spaceId: t.spaceId,
      threadId: t.threadId,
      botId: t.botId,
      type: "run.started",
      payload: {},
      runId: ref.runId,
      lease: { owner: "w1", fence: 1 },
    });
    const result = await t.events.finalizeRun({
      spaceId: t.spaceId,
      threadId: t.threadId,
      botId: t.botId,
      runId: ref.runId,
      taskId: sent.taskId as string,
      attemptId: "attempt",
      leaseOwner: "w1",
      leaseFence: 1,
      outcome: "completed",
      blocks: [{ kind: "text", text: "hi there" }],
    });
    expect(result).toMatchObject({ continuationRunId: null });
    const history = await t.messages.listBefore(
      { threadId: t.threadId, spaceId: t.spaceId },
      { limit: 10 },
    );
    expect(history.map((m) => m.role)).toEqual(["bot", "user"]);
    const run = await t.runs.get(ref);
    expect(run).toMatchObject({ status: "completed", error: null });
    expect(run?.completedAt).toBeInstanceOf(Date);
    expect(run?.firstResponseAt).toBeInstanceOf(Date);

    const abort = new AbortController();
    const seen: string[] = [];
    for await (const event of t.events.follow(t.threadId, -1, abort.signal)) {
      seen.push(event.type);
      if (event.type === "run.completed") abort.abort();
    }
    expect(seen).toEqual([
      "thread.message.created",
      "run.started",
      "thread.message.created",
      "run.completed",
    ]);
  });

  it("returns the same ids when a send is repeated with its nonce", async () => {
    const t = await setup();
    const first = await t.send({ clientNonce: "same" });
    const again = await t.send({ clientNonce: "same" });
    expect(again).toEqual(first);
  });

  it("refuses a second message while the bot has an active run", async () => {
    const t = await setup();
    await t.send();
    await expect(t.send()).rejects.toThrow(/not supported on DynamoDB/);
    await expect(t.send({ allowParallelRun: true })).resolves.toMatchObject({
      runId: expect.any(String),
    });
  });

  it("rejects finalize and events from a holder that lost the lease", async () => {
    const t = await setup();
    const sent = await t.send();
    const ref = { spaceId: t.spaceId, runId: sent.runId as string };
    await t.leases.claim(ref, { workerId: "w1", now: new Date(), leaseMs: 60_000 });
    await t.leases.start(ref, { workerId: "w1", fence: 1 });
    await t.leases.claim(ref, {
      workerId: "w2",
      now: new Date(Date.now() + 120_000),
      leaseMs: 60_000,
    });
    const base = {
      spaceId: t.spaceId,
      threadId: t.threadId,
      botId: t.botId,
      runId: ref.runId,
    };
    await expect(
      t.events.append({
        ...base,
        type: "run.started",
        payload: {},
        lease: { owner: "w1", fence: 1 },
      }),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    await expect(
      t.events.finalizeRun({
        ...base,
        taskId: sent.taskId as string,
        attemptId: "a",
        leaseOwner: "w1",
        leaseFence: 1,
        outcome: "failed",
        error: "late",
      }),
    ).resolves.toBe(false);
  });

  it("refuses to append to a cancelled run, except its terminal echo", async () => {
    const t = await setup();
    const sent = await t.send();
    const ref = { spaceId: t.spaceId, runId: sent.runId as string };
    await t.leases.cancel(ref);
    const base = { spaceId: t.spaceId, threadId: t.threadId, botId: t.botId, runId: ref.runId };
    await expect(
      t.events.append({ ...base, type: "run.started", payload: {} }),
    ).rejects.toBeInstanceOf(RunHistoryWriteError);
    await expect(
      t.events.append({ ...base, type: "run.cancelled", payload: {} }),
    ).resolves.toMatchObject({ type: "run.cancelled" });
  });
});
