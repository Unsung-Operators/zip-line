import type { MessageBlock } from "@rakazo/contracts";
import { SUB_THREAD_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import type { Prisma } from "@rakazo/db";
import {
  appendEventInTransaction,
  assertRunCanWriteHistory,
  createThreadMessageInTransaction,
  isUniqueViolation,
  reopenClosedThreadInTransaction,
  storedMessageBlocks,
  THREAD_LOCK_TRANSACTION_OPTIONS,
} from "@rakazo/db";
import { FEATURE_OFF_MESSAGE, serverFeatureEnabled } from "../features.js";
import type { RunContext } from "../runs/assembly/run-context.js";
import { runLeaseFor } from "../runs/assembly/run-messages.js";
import type { ExecutorDeps } from "../runs/executor/executor-deps.js";
import { wakeRun } from "../runs/wakeups/wake-run.js";

/** A run a bot starts in one of its own sub-threads with start_thread or send_to_thread. */
export const THREAD_TASK_TRIGGER = "thread_task";
/** The run that brings a sub-thread's result back to the chat that started it. */
export const THREAD_RESULT_TRIGGER = "thread_result";

export const START_THREAD_TOOL = "start_thread";
export const LIST_THREADS_TOOL = "list_threads";
export const SEND_TO_THREAD_TOOL = "send_to_thread";
export const READ_THREAD_TOOL = "read_thread";
export const THREAD_TOOL_NAMES: ReadonlySet<string> = new Set([
  START_THREAD_TOOL,
  LIST_THREADS_TOOL,
  SEND_TO_THREAD_TOOL,
  READ_THREAD_TOOL,
]);

const DEFAULT_MAX_OPEN_THREADS = 8;
const PROMPT_MAX_LENGTH = 20_000;
const RESULT_LIMIT = 12_000;
const SNIPPET_LIMIT = 300;
const READ_PAGE_DEFAULT = 10;
const READ_PAGE_MAX = 25;
const READ_TEXT_LIMIT = 4_000;
const LIST_LIMIT = 50;

type Env = Readonly<Record<string, string | undefined>>;

/** Whether this server offers the thread tools: their own flag, which also needs sub-threads. */
export function threadToolsEnabled(env: Env = process.env): boolean {
  return serverFeatureEnabled("thread_tools", env);
}

/** The most sub-threads one bot may hold open at once. */
function maxOpenThreads(env: Env = process.env): number {
  const parsed = Number.parseInt(env.RAKAZO_THREAD_TOOLS_MAX_OPEN ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_MAX_OPEN_THREADS;
}

/**
 * Whether a run is offered the thread tools: the flag is on and the run is in a bot's main chat.
 * A sub-thread, a group chat and an outside conversation get none, so threads nest one level only.
 */
export function threadToolsOffered(thread: ChatThread, env: Env = process.env): boolean {
  return threadToolsEnabled(env) && isBotMainChat(thread);
}

type ChatThread = {
  parentThreadId: string | null;
  groupId: string | null;
  botId: string | null;
  memberBotId: string | null;
  helperBotId: string | null;
  externalConversationId: string | null;
};

function isBotMainChat(thread: ChatThread): boolean {
  return (
    !thread.parentThreadId &&
    !thread.groupId &&
    !thread.helperBotId &&
    !thread.externalConversationId &&
    Boolean(thread.botId ?? thread.memberBotId)
  );
}

type ToolError = { error: string };
type ThreadToolCtx = Pick<
  RunContext,
  "deps" | "run" | "runId" | "bot" | "thread" | "privateMemberUserId"
>;

const clip = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

function gate(ctx: ThreadToolCtx): ToolError | null {
  if (!threadToolsEnabled()) return { error: FEATURE_OFF_MESSAGE.thread_tools };
  if (ctx.thread.parentThreadId)
    return {
      error:
        "Thread tools work from the bot's main chat. A sub-thread cannot start or drive other threads.",
    };
  if (!isBotMainChat(ctx.thread))
    return { error: "Only a bot's own chat takes sub-threads, not a group or outside chat." };
  return null;
}

function blocksText(blocks: readonly MessageBlock[]): string {
  return blocks
    .flatMap((block) => (block.kind === "text" ? [block.text] : []))
    .join("\n")
    .trim();
}

/** Writes the prompt into the thread as the user's message and queues a run that works from it. */
async function queueThreadRun(
  tx: Prisma.TransactionClient,
  ctx: ThreadToolCtx,
  input: { threadId: string; prompt: string; nonce: string },
): Promise<{ runId: string; eventSeq: number }> {
  const { run, bot } = ctx;
  const blocks: MessageBlock[] = [{ kind: "text", text: input.prompt }];
  const message = await createThreadMessageInTransaction(tx, {
    threadId: input.threadId,
    role: "user",
    authorUserId: run.userId,
    botId: bot.id,
    blocks,
    markUnread: false,
  });
  const task = await tx.task.create({
    data: {
      spaceId: run.spaceId,
      botId: bot.id,
      threadId: input.threadId,
      userId: run.userId,
      prompt: input.prompt,
      status: "queued",
    },
  });
  const queued = await tx.run.create({
    data: {
      spaceId: run.spaceId,
      botId: bot.id,
      threadId: input.threadId,
      taskId: task.id,
      userId: run.userId,
      status: "queued",
      trigger: THREAD_TASK_TRIGGER,
      sourceMessageId: message.id,
      delegatedFromRunId: ctx.runId,
      clientNonce: input.nonce,
    },
    select: { id: true },
  });
  const event = await appendEventInTransaction(tx, {
    spaceId: run.spaceId,
    threadId: input.threadId,
    botId: bot.id,
    type: "thread.message.created",
    payload: { messageId: message.id, role: "user", blocks },
  });
  return { runId: queued.id, eventSeq: event.seq };
}

/**
 * start_thread: opens a sub-thread of this chat, writes the task into it and queues a run there.
 * The run waits behind the bot's parallel-thread cap like any other, and its result comes back
 * to this chat when it ends.
 */
export async function startThreadFromTool(
  ctx: ThreadToolCtx,
  input: { title: string; prompt: string; key?: string; effectKey: string },
): Promise<ToolError | { threadId: string; status: "queued"; note: string }> {
  const refused = gate(ctx);
  if (refused) return refused;
  const prompt = input.prompt.trim();
  if (!prompt) return { error: "prompt is required: say what the thread should do." };
  if (prompt.length > PROMPT_MAX_LENGTH)
    return { error: `prompt is too long (limit ${PROMPT_MAX_LENGTH} characters).` };
  const title = clip(input.title.trim() || clip(prompt, 60), SUB_THREAD_TITLE_MAX_LENGTH);
  const key = input.key?.trim() || null;
  const { deps, run, thread } = ctx;
  const nonce = `thread-tool:${input.effectKey}`;
  const limit = maxOpenThreads();
  type Committed =
    | ToolError
    | { threadId: string; eventSeq: number; runId: string; replayed: boolean };
  let committed: Committed;
  try {
    committed = await deps.prisma.$transaction(async (tx): Promise<Committed> => {
      // Every start goes through this chat, so its lock makes the replay check and the limit exact
      // even when one turn starts several threads at once.
      await tx.$queryRaw`SELECT id FROM threads WHERE id = ${thread.id} FOR UPDATE`;
      const replay = await tx.run.findFirst({
        where: { spaceId: run.spaceId, clientNonce: nonce },
        select: { id: true, threadId: true },
      });
      if (replay)
        return { threadId: replay.threadId, eventSeq: 0, runId: replay.id, replayed: true };
      const open = await tx.thread.count({
        where: { parentThreadId: thread.id, spaceId: run.spaceId, closedAt: null },
      });
      if (open >= limit)
        return {
          error: `Too many open sub-threads (${limit}). Close a finished one with close_thread, then start this again.`,
        };
      await assertRunCanWriteHistory(tx, ctx.runId, { lease: runLeaseFor(deps, ctx.runId) });
      const created = await tx.thread.create({
        data: {
          spaceId: run.spaceId,
          userId: run.userId,
          memberUserId: ctx.privateMemberUserId,
          parentThreadId: thread.id,
          key,
          title,
        },
        select: { id: true },
      });
      const queued = await queueThreadRun(tx, ctx, { threadId: created.id, prompt, nonce });
      return { threadId: created.id, ...queued, replayed: false };
    }, THREAD_LOCK_TRANSACTION_OPTIONS);
  } catch (error) {
    if (isUniqueViolation(error)) return { error: "A thread with this key already exists." };
    throw error;
  }
  if ("error" in committed) return committed;
  if (!committed.replayed) {
    await deps.events.notify(committed.threadId, committed.eventSeq);
    await wakeRun(deps.jobs, committed.runId);
  }
  return {
    threadId: committed.threadId,
    status: "queued",
    note: "Started. It runs when one of your parallel-thread slots is free, and its result comes back to this chat when it finishes.",
  };
}

type OwnThread = { id: string; title: string | null; closedAt: Date | null };

async function ownSubThread(ctx: ThreadToolCtx, threadId: string): Promise<OwnThread | ToolError> {
  const row = await ctx.deps.prisma.thread.findFirst({
    where: { id: threadId, spaceId: ctx.run.spaceId, parentThreadId: ctx.thread.id },
    select: { id: true, title: true, closedAt: true },
  });
  return row ?? { error: "That is not one of your sub-threads in this chat." };
}

/** send_to_thread: posts a message into one of this chat's sub-threads and queues a run there. */
export async function sendToThreadFromTool(
  ctx: ThreadToolCtx,
  input: { threadId: string; message: string; effectKey: string },
): Promise<ToolError | { threadId: string; status: "queued"; reopened: boolean }> {
  const refused = gate(ctx);
  if (refused) return refused;
  const message = input.message.trim();
  if (!message) return { error: "message is required." };
  if (message.length > PROMPT_MAX_LENGTH)
    return { error: `message is too long (limit ${PROMPT_MAX_LENGTH} characters).` };
  const target = await ownSubThread(ctx, input.threadId.trim());
  if ("error" in target) return target;
  const { deps, run, bot } = ctx;
  const nonce = `thread-tool:${input.effectKey}`;
  const committed = await deps.prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${target.id} FOR UPDATE`;
    const replay = await tx.run.findFirst({
      where: { spaceId: run.spaceId, clientNonce: nonce },
      select: { id: true },
    });
    if (replay) return null;
    await assertRunCanWriteHistory(tx, ctx.runId, { lease: runLeaseFor(deps, ctx.runId) });
    const reopened = await reopenClosedThreadInTransaction(tx, {
      spaceId: run.spaceId,
      threadId: target.id,
      botId: bot.id,
    });
    const queued = await queueThreadRun(tx, ctx, { threadId: target.id, prompt: message, nonce });
    return { ...queued, reopened };
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (!committed) return { threadId: target.id, status: "queued", reopened: false };
  await deps.events.notify(target.id, committed.eventSeq);
  await wakeRun(deps.jobs, committed.runId);
  return { threadId: target.id, status: "queued", reopened: committed.reopened };
}

type ThreadStatus = "running" | "queued" | "waiting" | "idle" | "closed";

function threadStatus(closedAt: Date | null, latestRun: string | undefined): ThreadStatus {
  if (closedAt) return "closed";
  if (latestRun === "queued") return "queued";
  if (latestRun === "leased" || latestRun === "running") return "running";
  if (latestRun === "waiting_input" || latestRun === "waiting_takeover") return "waiting";
  return "idle";
}

/** list_threads: this chat's sub-threads with their state and the last thing a bot said in them. */
export async function listThreadsFromTool(
  ctx: ThreadToolCtx,
  input: { includeClosed?: boolean },
): Promise<
  | ToolError
  | {
      threads: Array<{
        threadId: string;
        title: string | null;
        status: ThreadStatus;
        lastActivity: string;
        lastResult: string | null;
      }>;
    }
> {
  const refused = gate(ctx);
  if (refused) return refused;
  const rows = await ctx.deps.prisma.thread.findMany({
    where: {
      parentThreadId: ctx.thread.id,
      spaceId: ctx.run.spaceId,
      ...(input.includeClosed ? {} : { closedAt: null }),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: LIST_LIMIT,
    select: {
      id: true,
      title: true,
      closedAt: true,
      createdAt: true,
      runs: { orderBy: { createdAt: "desc" }, take: 1, select: { status: true, updatedAt: true } },
      messages: {
        orderBy: { seq: "desc" },
        take: 1,
        where: { role: "bot" },
        select: { id: true, blocks: true, createdAt: true },
      },
    },
  });
  return {
    threads: rows.map((row) => {
      const latest = row.runs[0];
      const last = row.messages[0];
      const text = last ? blocksText(storedMessageBlocks(last)) : "";
      return {
        threadId: row.id,
        title: row.title,
        status: threadStatus(row.closedAt, latest?.status),
        lastActivity: (latest?.updatedAt ?? last?.createdAt ?? row.createdAt).toISOString(),
        lastResult: text ? clip(text, SNIPPET_LIMIT) : null,
      };
    }),
  };
}

/** read_thread: recent messages of one sub-thread, newest page first; `before` pages back. */
export async function readThreadFromTool(
  ctx: ThreadToolCtx,
  input: { threadId: string; limit?: number; before?: number },
): Promise<
  | ToolError
  | {
      threadId: string;
      title: string | null;
      closed: boolean;
      messages: Array<{ seq: number; role: string; text: string }>;
      nextBefore: number | null;
    }
> {
  const refused = gate(ctx);
  if (refused) return refused;
  const target = await ownSubThread(ctx, input.threadId.trim());
  if ("error" in target) return target;
  const limit = Math.min(Math.max(Math.trunc(input.limit ?? READ_PAGE_DEFAULT), 1), READ_PAGE_MAX);
  const rows = await ctx.deps.prisma.message.findMany({
    where: {
      threadId: target.id,
      role: { in: ["user", "bot"] },
      ...(typeof input.before === "number" ? { seq: { lt: input.before } } : {}),
    },
    orderBy: { seq: "desc" },
    take: limit + 1,
    select: { id: true, seq: true, role: true, blocks: true },
  });
  const page = rows.slice(0, limit);
  return {
    threadId: target.id,
    title: target.title,
    closed: target.closedAt !== null,
    messages: page
      .map((row) => ({
        seq: row.seq,
        role: row.role,
        text: clip(blocksText(storedMessageBlocks(row)) || "(no text)", READ_TEXT_LIMIT),
      }))
      .reverse(),
    nextBefore: rows.length > limit ? (page[page.length - 1]?.seq ?? null) : null,
  };
}

type OutcomeDeps = Pick<ExecutorDeps, "prisma"> & {
  events: Pick<ExecutorDeps["events"], "notify">;
  jobs?: Pick<ExecutorDeps["jobs"], "enqueue">;
};

/**
 * Brings a finished thread run's result back to the chat that started the thread, as a run there
 * so the bot can continue without polling. Each run returns once. With the feature off nothing is
 * started: a result left over from before is simply not delivered.
 */
export async function returnThreadTaskOutcome(
  deps: OutcomeDeps,
  run: { id: string; spaceId: string; botId: string; userId: string; threadId: string },
  outcome: { status: "completed" | "failed"; text: string },
): Promise<void> {
  if (!threadToolsEnabled()) return;
  const wakeRunId = await deps.prisma.$transaction(async (tx) => {
    const child = await tx.thread.findUnique({
      where: { id: run.threadId },
      select: { id: true, title: true, parentThreadId: true },
    });
    if (!child?.parentThreadId) return null;
    // The chat that started the thread first, like every other lock order in a chat.
    await tx.$queryRaw`SELECT id FROM threads WHERE id = ${child.parentThreadId} FOR UPDATE`;
    const claimed = await tx.run.updateMany({
      where: {
        id: run.id,
        trigger: THREAD_TASK_TRIGGER,
        status: { in: ["completed", "failed", "cancelled"] },
        botOutcomeReturnedAt: null,
      },
      data: { botOutcomeReturnedAt: new Date() },
    });
    if (claimed.count !== 1) return null;
    const [member, bot] = await Promise.all([
      tx.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: run.spaceId, userId: run.userId } },
        select: { id: true },
      }),
      tx.bot.findFirst({
        where: { id: run.botId, spaceId: run.spaceId, archivedAt: null },
        select: { id: true },
      }),
    ]);
    if (!member || !bot) return null;
    const result = clip(outcome.text.trim() || "done.", RESULT_LIMIT);
    const label = child.title ? `"${child.title}"` : child.id;
    const prompt =
      outcome.status === "completed"
        ? `Your sub-thread ${label} (id ${child.id}) finished. Its result:\n\n${result}\n\nContinue with what you were doing, using this result. Use read_thread for more detail.`
        : `Your sub-thread ${label} (id ${child.id}) failed: ${result}\n\nDecide whether to retry it with send_to_thread or carry on without it.`;
    const task = await tx.task.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: child.parentThreadId,
        userId: run.userId,
        prompt,
        status: "queued",
      },
    });
    const wake = await tx.run.create({
      data: {
        spaceId: run.spaceId,
        botId: run.botId,
        threadId: child.parentThreadId,
        taskId: task.id,
        userId: run.userId,
        status: "queued",
        trigger: THREAD_RESULT_TRIGGER,
        delegatedFromRunId: run.id,
        clientNonce: `thread-result:${run.id}`,
      },
      select: { id: true },
    });
    return wake.id;
  }, THREAD_LOCK_TRANSACTION_OPTIONS);
  if (wakeRunId && deps.jobs) await wakeRun(deps.jobs, wakeRunId);
}
