import { randomUUID } from "node:crypto";
import { createDb, createThreadMessage, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll, describe, expect, it, vi } from "vitest";
import {
  listThreadsFromTool,
  readThreadFromTool,
  returnThreadTaskOutcome,
  sendToThreadFromTool,
  startThreadFromTool,
  THREAD_RESULT_TRIGGER,
  THREAD_TASK_TRIGGER,
} from "./thread-tasks.js";

const databaseUrl = process.env.DATABASE_URL;
const describePostgres = process.env.VERIFY_DATABASE && databaseUrl ? describe : describe.skip;

describePostgres("thread tools (PostgreSQL)", () => {
  const db = createDb(databaseUrl!);
  afterAll(() => db.pool.end());

  /** A bot with its main chat and a run working in it, plus the deps the tools use. */
  async function fixture() {
    return runAsSystem("thread tools fixture", async () => {
      const me = await provisionMessagingIdentity(db.prisma, {
        provider: "email",
        address: `threads-${randomUUID()}@example.test`,
      });
      const thread = await db.prisma.thread.findFirstOrThrow({ where: { botId: me.botId } });
      const task = await db.prisma.task.create({
        data: {
          spaceId: me.spaceId,
          botId: me.botId,
          userId: me.userId,
          threadId: thread.id,
          prompt: "p",
          status: "running",
        },
      });
      const run = await db.prisma.run.create({
        data: {
          spaceId: me.spaceId,
          botId: me.botId,
          userId: me.userId,
          threadId: thread.id,
          taskId: task.id,
          status: "running",
          trigger: "user",
        },
      });
      const jobs = { enqueue: vi.fn(async () => undefined) };
      const notify = vi.fn(async () => undefined);
      const ctx = {
        deps: { prisma: db.prisma, events: { notify }, jobs },
        run,
        runId: run.id,
        bot: { id: me.botId },
        thread,
        privateMemberUserId: null,
      } as never;
      return { me, thread, run, ctx, jobs };
    });
  }

  const finish = (runId: string, status: "completed" | "failed" = "completed") =>
    runAsSystem("thread tools fixture", () =>
      db.prisma.run.update({ where: { id: runId }, data: { status } }),
    );

  it("runs two threads and brings both results back to the chat", async () => {
    const { me, thread, ctx, jobs } = await fixture();
    const a = await runAsSystem("t", () =>
      startThreadFromTool(ctx, { title: "A", prompt: "do a", effectKey: "ea" }),
    );
    const b = await runAsSystem("t", () =>
      startThreadFromTool(ctx, { title: "B", prompt: "do b", effectKey: "eb" }),
    );
    if ("error" in a || "error" in b) throw new Error("start failed");
    expect(a.threadId).not.toBe(b.threadId);
    expect(jobs.enqueue).toHaveBeenCalledTimes(2);

    const runs = await runAsSystem("t", () =>
      db.prisma.run.findMany({ where: { trigger: THREAD_TASK_TRIGGER, botId: me.botId } }),
    );
    expect(runs).toHaveLength(2);
    const listed = await runAsSystem("t", () => listThreadsFromTool(ctx, {}));
    expect(listed).toMatchObject({ threads: [{ status: "queued" }, { status: "queued" }] });

    for (const run of runs) {
      await finish(run.id);
      await runAsSystem("t", () =>
        returnThreadTaskOutcome({ prisma: db.prisma, events: { notify: vi.fn() }, jobs }, run, {
          status: "completed",
          text: `result ${run.threadId}`,
        }),
      );
      // A second return does nothing.
      await runAsSystem("t", () =>
        returnThreadTaskOutcome({ prisma: db.prisma, events: { notify: vi.fn() }, jobs }, run, {
          status: "completed",
          text: "again",
        }),
      );
    }
    const results = await runAsSystem("t", () =>
      db.prisma.run.findMany({
        where: { threadId: thread.id, trigger: THREAD_RESULT_TRIGGER },
        include: { task: true },
      }),
    );
    expect(results).toHaveLength(2);
    for (const r of results) expect(r.task?.prompt).toContain("result ");
    expect(results.map((r) => r.task?.prompt).join()).toContain(a.threadId);
    expect(results.map((r) => r.task?.prompt).join()).toContain(b.threadId);
  });

  it("replays a start with the same effect key without a second thread", async () => {
    const { ctx } = await fixture();
    const first = await runAsSystem("t", () =>
      startThreadFromTool(ctx, { title: "A", prompt: "x", effectKey: "same" }),
    );
    const again = await runAsSystem("t", () =>
      startThreadFromTool(ctx, { title: "A", prompt: "x", effectKey: "same" }),
    );
    expect(again).toMatchObject({ threadId: (first as { threadId: string }).threadId });
    const listed = await runAsSystem("t", () => listThreadsFromTool(ctx, {}));
    expect((listed as { threads: unknown[] }).threads).toHaveLength(1);
  });

  it("limits open sub-threads and reopens a closed one on send", async () => {
    vi.stubEnv("RAKAZO_THREAD_TOOLS_MAX_OPEN", "1");
    try {
      const { ctx, thread } = await fixture();
      const one = await runAsSystem("t", () =>
        startThreadFromTool(ctx, { title: "A", prompt: "x", effectKey: "1" }),
      );
      const two = await runAsSystem("t", () =>
        startThreadFromTool(ctx, { title: "B", prompt: "y", effectKey: "2" }),
      );
      expect(two).toHaveProperty("error");
      const id = (one as { threadId: string }).threadId;
      await runAsSystem("t", () =>
        db.prisma.thread.update({ where: { id }, data: { closedAt: new Date() } }),
      );
      const sent = await runAsSystem("t", () =>
        sendToThreadFromTool(ctx, { threadId: id, message: "more", effectKey: "3" }),
      );
      expect(sent).toMatchObject({ threadId: id, reopened: true });
      const row = await runAsSystem("t", () =>
        db.prisma.thread.findUniqueOrThrow({ where: { id } }),
      );
      expect(row.closedAt).toBeNull();
      expect(row.parentThreadId).toBe(thread.id);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads a thread in pages and refuses another bot's thread", async () => {
    const { ctx, me } = await fixture();
    const started = await runAsSystem("t", () =>
      startThreadFromTool(ctx, { title: "A", prompt: "first", effectKey: "r1" }),
    );
    const id = (started as { threadId: string }).threadId;
    for (const text of ["two", "three"])
      await runAsSystem("t", () =>
        createThreadMessage(db.prisma, {
          threadId: id,
          botId: me.botId,
          role: "bot",
          blocks: [{ kind: "text", text }],
        }),
      );
    const page = await runAsSystem("t", () => readThreadFromTool(ctx, { threadId: id, limit: 2 }));
    expect(page).toMatchObject({ messages: [{ text: "two" }, { text: "three" }] });
    const next = (page as { nextBefore: number }).nextBefore;
    const older = await runAsSystem("t", () =>
      readThreadFromTool(ctx, { threadId: id, limit: 2, before: next }),
    );
    expect(older).toMatchObject({ messages: [{ text: "first" }], nextBefore: null });

    const other = await fixture();
    const foreign = await runAsSystem("t", () => readThreadFromTool(other.ctx, { threadId: id }));
    expect(foreign).toHaveProperty("error");
  });

  it("starts nothing when the feature is off", async () => {
    vi.stubEnv("RAKAZO_FEATURE_THREAD_TOOLS", "off");
    try {
      const { ctx } = await fixture();
      const result = await runAsSystem("t", () =>
        startThreadFromTool(ctx, { title: "A", prompt: "x", effectKey: "off" }),
      );
      expect(result).toHaveProperty("error");
      const listed = await runAsSystem("t", () => listThreadsFromTool(ctx, {}));
      expect(listed).toHaveProperty("error");
    } finally {
      vi.unstubAllEnvs();
    }
  });
});
