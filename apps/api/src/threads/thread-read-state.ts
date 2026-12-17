import { ORPCError } from "@orpc/server";
import type { Actor } from "@rakazo/contracts";
import type { Dal, ThreadReadStore } from "@rakazo/dal";
import { createPostgresThreadReadStore, THREAD_READ_STORE } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { markThreadUnreadFromFor } from "@rakazo/db";
import type { ThreadTarget } from "./thread-target.js";

/** The read-state store for the backend `DB_BACKEND` selects; Postgres without a DAL. */
export function threadReads(deps: { prisma: PrismaClient; dal?: Dal }): ThreadReadStore {
  return deps.dal ? deps.dal.store(THREAD_READ_STORE) : createPostgresThreadReadStore(deps.prisma);
}

/** The actor's own read state for a chat. */
function readerOf(actor: Actor, target: ThreadTarget) {
  return { threadId: target.threadId, spaceId: actor.spaceId, userId: actor.userId };
}

/**
 * Marks the chat read up to the client's displayed sequence (or latest). Returns the seq they
 * had read up to before, or null when it wasn't unread for them or nothing new arrived.
 */
export function markThreadRead(
  reads: ThreadReadStore,
  actor: Actor,
  target: ThreadTarget,
  options: { displayedSeq?: number } = {},
): Promise<number | null> {
  return reads.markRead(readerOf(actor, target), options);
}

/**
 * Marks the chat unread for the actor from one of its messages: their read cursor moves to just
 * before it, so their next open puts the New divider above that message.
 */
export async function markThreadUnreadFrom(
  prisma: PrismaClient,
  actor: Actor,
  target: ThreadTarget,
  messageId: string,
) {
  if (!(await markThreadUnreadFromFor(prisma, readerOf(actor, target), messageId))) {
    throw new ORPCError("NOT_FOUND");
  }
}

export async function setThreadUnreadState(
  reads: ThreadReadStore,
  actor: Actor,
  target: ThreadTarget,
  unread: boolean,
) {
  await reads.setUnread(readerOf(actor, target), unread);
}

/** The longest a chat can be snoozed. */
const MAX_SNOOZE_MS = 366 * 24 * 60 * 60 * 1000;

/** Snoozes the chat for the actor until `until`, or wakes it with null. */
export async function setThreadSnooze(
  reads: ThreadReadStore,
  actor: Actor,
  target: ThreadTarget,
  until: string | null,
  now = Date.now(),
) {
  const wake = until === null ? null : new Date(until);
  if (wake && (wake.getTime() <= now || wake.getTime() - now > MAX_SNOOZE_MS)) {
    throw new ORPCError("BAD_REQUEST", { message: "Pick a time within the next year" });
  }
  await reads.setSnooze(readerOf(actor, target), wake);
}
