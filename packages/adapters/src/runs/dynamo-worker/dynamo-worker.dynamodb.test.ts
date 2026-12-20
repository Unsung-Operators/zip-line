import { randomUUID } from "node:crypto";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  createDynamoRunSweeper,
  createDynamoThreadEvents,
  ensureMainTable,
  MAIN_CHAT_STORE,
  MESSAGE_STORE,
  ROUTINE_STORE,
  RUN_LEASE_STORE,
  RUN_RECORD_STORE,
  SUB_THREAD_STORE,
} from "@rakazo/dal";
import { describe, expect, it } from "vitest";
import { createDynamoWorker } from "./dynamo-worker.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

/** One table per test, so the cross-space reads of a pass see only this test's items. */
async function setup(options: { failFirstStart?: boolean; graceMs?: number } = {}) {
  const env = {
    ...process.env,
    DB_BACKEND: "dynamodb",
    DYNAMODB_TABLE: `zipline-worker-${randomUUID().slice(0, 12)}`,
  };
  const handle = await createDynamoHandle(env);
  await ensureMainTable(handle.client, handle.table);
  const dal = await createDalFromEnv({ env });
  const spaceId = id("space");
  const userId = id("user");
  const bot = await dal.store(BOT_STORE).create({
    spaceId,
    userId,
    name: "Ada",
    color: "#112233",
    instructions: "",
  });
  if (!bot) throw new Error("bot not created");
  const chat = await dal
    .store(MAIN_CHAT_STORE)
    .createBotChat({ spaceId, userId, botId: bot.id, name: "Ada" });
  const events = createDynamoThreadEvents({
    handle,
    messages: dal.store(MESSAGE_STORE),
    runs: dal.store(RUN_RECORD_STORE),
    leases: dal.store(RUN_LEASE_STORE),
  });
  const started: { spaceId: string; runId: string; size?: string }[] = [];
  let failures = options.failFirstStart ? 1 : 0;
  const worker = createDynamoWorker({
    sweeper: createDynamoRunSweeper(handle),
    runs: dal.store(RUN_RECORD_STORE),
    routines: dal.store(ROUTINE_STORE),
    bots: dal.store(BOT_STORE),
    mainChats: dal.store(MAIN_CHAT_STORE),
    subThreads: dal.store(SUB_THREAD_STORE),
    events,
    graceMs: options.graceMs ?? 60_000,
    startRun: async (run) => {
      if (failures > 0) {
        failures--;
        throw new Error("bus down");
      }
      started.push(run);
    },
  });
  const routine = (overrides: Record<string, unknown> = {}) =>
    dal.store(ROUTINE_STORE).create({
      spaceId,
      botId: bot.id,
      userId,
      name: "Daily",
      prompt: "Say hi",
      crons: ["*/5 * * * *"],
      active: true,
      nextRunAt: new Date(Date.now() - 1000),
      ...overrides,
    });
  return { dal, events, worker, started, routine, spaceId, userId, bot, threadId: chat.id };
}

describe.skipIf(!endpoint)("DynamoDB worker", () => {
  it("starts a due routine once and moves it on", async () => {
    const t = await setup();
    const routine = await t.routine();
    const first = await t.worker.reconcile();
    expect(first).toMatchObject({ routinesFired: 1, failures: 0 });
    expect(t.started).toHaveLength(1);
    const messages = await t.dal
      .store(MESSAGE_STORE)
      .listBefore({ threadId: t.threadId, spaceId: t.spaceId }, { limit: 10 });
    expect(messages).toHaveLength(1);
    const run = await t.dal
      .store(RUN_RECORD_STORE)
      .get({ spaceId: t.spaceId, runId: t.started[0]?.runId as string });
    expect(run).toMatchObject({ trigger: "routine", routineId: routine.id, threadId: t.threadId });
    const after = await t.dal.store(ROUTINE_STORE).get(t.spaceId, routine.id);
    expect(after?.nextRunAt && after.nextRunAt.getTime() > Date.now()).toBe(true);
    expect(after?.lastRunAt).not.toBeNull();
    // The routine is no longer due, and its running run is not overdue.
    expect((await t.worker.reconcile()).routinesFired).toBe(0);
    expect(t.started).toHaveLength(1);
  });

  it("retries an occurrence whose hand-off failed without sending it twice", async () => {
    const t = await setup({ failFirstStart: true });
    const routine = await t.routine();
    const first = await t.worker.reconcile();
    expect(first.failures).toBeGreaterThanOrEqual(1);
    expect(
      (await t.dal.store(ROUTINE_STORE).get(t.spaceId, routine.id))?.nextRunAt?.getTime(),
    ).toBe(routine.nextRunAt?.getTime());
    await t.worker.reconcile();
    expect(t.started.length).toBeGreaterThanOrEqual(1);
    const messages = await t.dal
      .store(MESSAGE_STORE)
      .listBefore({ threadId: t.threadId, spaceId: t.spaceId }, { limit: 10 });
    expect(messages).toHaveLength(1);
    const after = await t.dal.store(ROUTINE_STORE).get(t.spaceId, routine.id);
    expect(after?.nextRunAt && after.nextRunAt.getTime() > Date.now()).toBe(true);
  });

  it("leaves a routine due while its bot is still working", async () => {
    const t = await setup();
    await t.events.sendUserMessage({
      spaceId: t.spaceId,
      threadId: t.threadId,
      botId: t.bot.id,
      userId: t.userId,
      blocks: [{ kind: "text", text: "busy" }],
      prompt: "busy",
      trigger: "user",
      clientNonce: "n1",
    });
    const routine = await t.routine();
    const result = await t.worker.reconcile();
    expect(result.routinesBusy).toBe(1);
    expect(
      (await t.dal.store(ROUTINE_STORE).get(t.spaceId, routine.id))?.nextRunAt?.getTime(),
    ).toBe(routine.nextRunAt?.getTime());
  });

  it("turns a one-time routine off after it fires", async () => {
    const t = await setup();
    const routine = await t.routine({ crons: ["@once"] });
    expect((await t.worker.reconcile()).routinesFired).toBe(1);
    const after = await t.dal.store(ROUTINE_STORE).get(t.spaceId, routine.id);
    expect(after).toMatchObject({ active: false, nextRunAt: null });
  });

  it("hands an overdue queued run and an expired lease back to an executor", async () => {
    const t = await setup({ graceMs: 0 });
    const send = (nonce: string, text: string) =>
      t.events.sendUserMessage({
        spaceId: t.spaceId,
        threadId: t.threadId,
        botId: t.bot.id,
        userId: t.userId,
        blocks: [{ kind: "text", text }],
        prompt: text,
        trigger: "user",
        clientNonce: nonce,
        allowParallelRun: true,
      });
    const queued = await send("q", "queued");
    const lost = await send("l", "lost");
    const done = await send("d", "done");
    const leases = t.dal.store(RUN_LEASE_STORE);
    const ref = (runId: string | null) => ({ spaceId: t.spaceId, runId: runId as string });
    // A function that died mid-turn: its lease ended a minute ago.
    await leases.claim(ref(lost.runId), {
      workerId: "dead",
      now: new Date(Date.now() - 60_000),
      leaseMs: 1000,
    });
    // A finished run is nobody's work.
    const claimed = await leases.claim(ref(done.runId), {
      workerId: "w",
      now: new Date(),
      leaseMs: 60_000,
    });
    const holder = { workerId: "w", fence: claimed?.fence as number };
    await leases.start(ref(done.runId), holder);
    await leases.release(ref(done.runId), holder, { status: "completed" });

    const result = await t.worker.reconcile();
    expect(result.failures).toBe(0);
    const handed = t.started.map((run) => run.runId).sort();
    expect(handed).toEqual([queued.runId, lost.runId].sort());
  });

  it("does not take a run whose lease is still live", async () => {
    const t = await setup();
    const sent = await t.events.sendUserMessage({
      spaceId: t.spaceId,
      threadId: t.threadId,
      botId: t.bot.id,
      userId: t.userId,
      blocks: [{ kind: "text", text: "hi" }],
      prompt: "hi",
      trigger: "user",
    });
    const ref = { spaceId: t.spaceId, runId: sent.runId as string };
    const leases = t.dal.store(RUN_LEASE_STORE);
    await leases.claim(ref, { workerId: "w", now: new Date(), leaseMs: 60_000 });
    expect((await t.worker.reconcile()).runsStarted).toBe(0);
    // Renewing moves the index entry, so the lease still counts as live.
    const claimed = await leases.get(ref);
    await leases.heartbeat(ref, {
      workerId: "w",
      fence: claimed?.fence as number,
      now: new Date(),
      leaseMs: 60_000,
    });
    expect((await t.worker.reconcile()).runsStarted).toBe(0);
    expect(t.started).toHaveLength(0);
  });
});
