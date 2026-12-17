import type { Actor } from "@rakazo/contracts";
import { SUB_THREAD_KEY_MAX_LENGTH, SUB_THREAD_TITLE_MAX_LENGTH } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";
import { memberVisibleWhere } from "../bots/member-threads.js";
import type { Prisma, PrismaClient } from "../database/client.js";
import { isUniqueViolation } from "../database/prisma-errors.js";
import { reopenClosedThreadInTransaction } from "./events.js";

type Scope = Pick<Actor, "spaceId" | "userId">;

const SUB_THREAD_LIST_LIMIT = 200;
const SUB_THREAD_SIDEBAR_LIMIT = 500;

const subThreadSelect = {
  id: true,
  parentThreadId: true,
  parentMessageId: true,
  key: true,
  title: true,
  closedAt: true,
  createdAt: true,
  nextMessageSeq: true,
  parentThread: { select: { botId: true, memberBotId: true } },
} as const;

type SubThreadRow = Prisma.ThreadGetPayload<{ select: typeof subThreadSelect }>;

export interface SubThread {
  id: string;
  parentThreadId: string;
  parentMessageId: string | null;
  /** The bot whose chat this branches from. */
  botId: string;
  key: string | null;
  title: string | null;
  closedAt: Date | null;
  createdAt: Date;
  /** Messages written so far, counting any a clear removed. */
  messageCount: number;
}

function toSubThread(row: SubThreadRow): SubThread {
  const botId = row.parentThread?.botId ?? row.parentThread?.memberBotId;
  if (!row.parentThreadId || !botId) throw new Error("Not a sub-thread of a bot's chat");
  return {
    id: row.id,
    parentThreadId: row.parentThreadId,
    parentMessageId: row.parentMessageId,
    botId,
    key: row.key,
    title: row.title,
    closedAt: row.closedAt,
    createdAt: row.createdAt,
    messageCount: row.nextMessageSeq,
  };
}

const notFound = () => new ClientError("NOT_FOUND", "Thread not found");

function cleanText(value: string | undefined, max: number, label: string): string | null {
  const text = value?.trim();
  if (!text) return null;
  if (text.length > max) throw new ClientError("BAD_REQUEST", `${label} is too long`);
  return text;
}

/**
 * Starts a sub-thread of a bot's chat, optionally from one of its messages. The parent must be a
 * bot's main chat the actor can read; group chats and outside conversations take no sub-threads.
 * It copies the parent's member, so a private chat's sub-thread stays that member's alone.
 */
export async function createSubThread(
  prisma: Pick<PrismaClient, "thread" | "message">,
  actor: Scope,
  input: { parentThreadId: string; parentMessageId?: string; key?: string; title?: string },
): Promise<SubThread> {
  const parent = await prisma.thread.findFirst({
    where: {
      id: input.parentThreadId,
      spaceId: actor.spaceId,
      parentThreadId: null,
      groupId: null,
      externalConversationId: null,
      AND: [
        { OR: [{ botId: { not: null } }, { memberBotId: { not: null } }] },
        memberVisibleWhere(actor.userId),
      ],
    },
    select: { id: true, memberUserId: true },
  });
  if (!parent) throw notFound();
  if (input.parentMessageId) {
    const message = await prisma.message.findFirst({
      where: { id: input.parentMessageId, threadId: parent.id },
      select: { id: true },
    });
    if (!message) throw new ClientError("BAD_REQUEST", "That message is not in this chat");
  }
  try {
    const row = await prisma.thread.create({
      data: {
        spaceId: actor.spaceId,
        userId: actor.userId,
        memberUserId: parent.memberUserId,
        parentThreadId: parent.id,
        parentMessageId: input.parentMessageId ?? null,
        key: cleanText(input.key, SUB_THREAD_KEY_MAX_LENGTH, "Key"),
        title: cleanText(input.title, SUB_THREAD_TITLE_MAX_LENGTH, "Title"),
      },
      select: subThreadSelect,
    });
    return toSubThread(row);
  } catch (error) {
    if (isUniqueViolation(error))
      throw new ClientError("CONFLICT", "A thread with this key already exists");
    throw error;
  }
}

async function loadSubThreadRow(prisma: Pick<PrismaClient, "thread">, actor: Scope, id: string) {
  const row = await prisma.thread.findFirst({
    where: {
      id,
      spaceId: actor.spaceId,
      parentThreadId: { not: null },
      ...memberVisibleWhere(actor.userId),
    },
    select: subThreadSelect,
  });
  if (!row) throw notFound();
  return row;
}

/** A sub-thread the actor can read; one they cannot see is not found, as for any thread. */
export async function getSubThread(
  prisma: Pick<PrismaClient, "thread">,
  actor: Scope,
  id: string,
): Promise<SubThread> {
  return toSubThread(await loadSubThreadRow(prisma, actor, id));
}

/** The sub-threads of one chat, newest first; by default only the open ones. */
export async function listSubThreads(
  prisma: Pick<PrismaClient, "thread">,
  actor: Scope,
  input: { parentThreadId: string; state?: "open" | "closed" | "all"; key?: string },
): Promise<SubThread[]> {
  const state = input.state ?? "open";
  const closed: Prisma.ThreadWhereInput =
    state === "open" ? { closedAt: null } : state === "closed" ? { closedAt: { not: null } } : {};
  const rows = await prisma.thread.findMany({
    where: {
      parentThreadId: input.parentThreadId,
      spaceId: actor.spaceId,
      ...memberVisibleWhere(actor.userId),
      ...closed,
      ...(input.key ? { key: input.key } : {}),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: SUB_THREAD_LIST_LIMIT,
    select: subThreadSelect,
  });
  return rows.map(toSubThread);
}

/**
 * Every open sub-thread of the bots' chats the actor can read, newest first: what the sidebar
 * lists under each bot. Closed threads are left out; they have their own view.
 */
export async function listOpenSubThreadsForActor(
  prisma: Pick<PrismaClient, "thread">,
  actor: Scope,
): Promise<SubThread[]> {
  const rows = await prisma.thread.findMany({
    where: {
      spaceId: actor.spaceId,
      parentThreadId: { not: null },
      closedAt: null,
      parentThread: { OR: [{ botId: { not: null } }, { memberBotId: { not: null } }] },
      ...memberVisibleWhere(actor.userId),
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    take: SUB_THREAD_SIDEBAR_LIMIT,
    select: subThreadSelect,
  });
  return rows.map(toSubThread);
}

export async function renameSubThread(
  prisma: Pick<PrismaClient, "thread">,
  actor: Scope,
  id: string,
  title: string,
): Promise<SubThread> {
  await loadSubThreadRow(prisma, actor, id);
  const row = await prisma.thread.update({
    where: { id },
    data: { title: cleanText(title, SUB_THREAD_TITLE_MAX_LENGTH, "Title") },
    select: subThreadSelect,
  });
  return toSubThread(row);
}

/** Closing keeps the thread readable by id; it only leaves the default list. */
export async function closeSubThread(
  prisma: Pick<PrismaClient, "thread">,
  actor: Scope,
  id: string,
): Promise<SubThread> {
  const current = await loadSubThreadRow(prisma, actor, id);
  if (current.closedAt) return toSubThread(current);
  const row = await prisma.thread.update({
    where: { id },
    data: { closedAt: new Date() },
    select: subThreadSelect,
  });
  return toSubThread(row);
}

export async function reopenSubThread(
  prisma: Pick<PrismaClient, "thread" | "$transaction">,
  actor: Scope,
  id: string,
): Promise<SubThread> {
  const current = toSubThread(await loadSubThreadRow(prisma, actor, id));
  await prisma.$transaction((tx) =>
    reopenClosedThreadInTransaction(tx, {
      spaceId: actor.spaceId,
      threadId: id,
      botId: current.botId,
    }),
  );
  return getSubThread(prisma, actor, id);
}

/**
 * The sub-thread a routine or an inbound delivery runs in, for a caller that has already decided
 * the work may happen in `parentThreadId`'s bot chat. A key finds the open or closed thread that
 * holds it or creates it, so two events with one key share a thread, even when they race: the
 * loser of the unique index reads the winner's thread. No key makes a fresh thread each time.
 * Group chats and outside conversations take no sub-threads, so a parent that is neither a bot's
 * own chat nor a member's chat with the bot is refused.
 */
export async function openSubThreadForWork(
  prisma: Pick<PrismaClient, "thread">,
  input: {
    spaceId: string;
    userId: string;
    parentThreadId: string;
    key?: string | null;
    title?: string | null;
  },
): Promise<{ id: string; created: boolean }> {
  const parent = await prisma.thread.findFirst({
    where: {
      id: input.parentThreadId,
      spaceId: input.spaceId,
      parentThreadId: null,
      groupId: null,
      externalConversationId: null,
      OR: [{ botId: { not: null } }, { memberBotId: { not: null } }],
    },
    select: { id: true, memberUserId: true },
  });
  if (!parent) throw notFound();
  const key = input.key?.trim() || null;
  if (key && key.length > SUB_THREAD_KEY_MAX_LENGTH)
    throw new ClientError("BAD_REQUEST", "Key is too long");
  const byKey = () =>
    key
      ? prisma.thread.findFirst({
          where: { spaceId: input.spaceId, parentThreadId: parent.id, key },
          select: { id: true },
        })
      : null;
  const existing = await byKey();
  if (existing) return { id: existing.id, created: false };
  try {
    const row = await prisma.thread.create({
      data: {
        spaceId: input.spaceId,
        userId: input.userId,
        memberUserId: parent.memberUserId,
        parentThreadId: parent.id,
        key,
        title: input.title?.trim().slice(0, SUB_THREAD_TITLE_MAX_LENGTH) || null,
      },
      select: { id: true },
    });
    return { id: row.id, created: true };
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const winner = await byKey();
    if (!winner) throw error;
    return { id: winner.id, created: false };
  }
}

/**
 * Closes a sub-thread for work that has finished with it (a webhook's `rakazo_thread_close`). The
 * thread stays readable by id and reopens when anything new arrives on it. A main chat is never
 * closed. Returns whether this call closed it.
 */
export async function closeSubThreadForWork(
  prisma: Pick<PrismaClient, "thread">,
  input: { spaceId: string; threadId: string },
): Promise<boolean> {
  const { count } = await prisma.thread.updateMany({
    where: {
      id: input.threadId,
      spaceId: input.spaceId,
      parentThreadId: { not: null },
      closedAt: null,
    },
    data: { closedAt: new Date() },
  });
  return count > 0;
}

/**
 * Which of these threads have a run working or waiting. A thread with a run under way is
 * running; one whose only runs are queued (waiting for a slot, its chat or a wake) is queued.
 */
export async function subThreadRunStates(
  prisma: Pick<PrismaClient, "run">,
  threadIds: readonly string[],
): Promise<Map<string, "running" | "queued">> {
  const states = new Map<string, "running" | "queued">();
  if (threadIds.length === 0) return states;
  const runs = await prisma.run.findMany({
    where: { threadId: { in: [...threadIds] }, status: { in: ["queued", "leased", "running"] } },
    select: { threadId: true, status: true },
  });
  for (const run of runs) {
    if (run.status === "queued") {
      if (!states.has(run.threadId)) states.set(run.threadId, "queued");
    } else states.set(run.threadId, "running");
  }
  return states;
}

/** The checks a new or renamed sub-thread's key and title go through, for every backend. */
export const cleanSubThreadKey = (value: string | undefined) =>
  cleanText(value, SUB_THREAD_KEY_MAX_LENGTH, "Key");
export const cleanSubThreadTitle = (value: string | undefined) =>
  cleanText(value, SUB_THREAD_TITLE_MAX_LENGTH, "Title");
/** A title for work-opened threads: trimmed and cut to length rather than refused. */
export const clipSubThreadTitle = (value: string | null | undefined) =>
  value?.trim().slice(0, SUB_THREAD_TITLE_MAX_LENGTH) || null;
