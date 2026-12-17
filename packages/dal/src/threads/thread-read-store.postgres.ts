import type { Db } from "@rakazo/db";
import {
  markThreadReadFor,
  membersSnoozing,
  setThreadSnoozeFor,
  setThreadUnreadFor,
} from "@rakazo/db";
import type { ThreadReadStore } from "./thread-read-store.js";

/** Today's behaviour behind the interface: `thread_reads`, with the thread row held while it changes. */
export function createPostgresThreadReadStore(prisma: Db): ThreadReadStore {
  return {
    async get(reader) {
      const row = await prisma.threadRead.findUnique({
        where: { threadId_userId: { threadId: reader.threadId, userId: reader.userId } },
        select: { unread: true, lastReadSeq: true, snoozedUntil: true },
      });
      return row ?? undefined;
    },
    markRead: (reader, options = {}) => markThreadReadFor(prisma, reader, options),
    setUnread: (reader, unread) => setThreadUnreadFor(prisma, reader, unread),
    setSnooze: (reader, until) => setThreadSnoozeFor(prisma, reader, until),
    membersSnoozing: (thread, userIds) => membersSnoozing(prisma, thread.threadId, userIds),
  };
}
