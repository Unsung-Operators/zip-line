import type { Prisma, PrismaClient } from "@rakazo/db";
import type { ThreadHistoryStore } from "./thread-history-store.js";

type MessageDb = Pick<PrismaClient | Prisma.TransactionClient, "message">;

/** Today's behaviour behind the interface: `messages` ordered by `(threadId, seq)`. */
export function createPostgresThreadHistoryStore(prisma: MessageDb): ThreadHistoryStore {
  return {
    async seqOf(thread, messageId) {
      const row = await prisma.message.findFirst({
        where: { id: messageId, threadId: thread.threadId },
        select: { seq: true },
      });
      return row?.seq;
    },
    async pageBefore(thread, { before, take }) {
      return await prisma.message.findMany({
        where: {
          threadId: thread.threadId,
          ...(before === undefined ? {} : { seq: { lt: before } }),
        },
        orderBy: { seq: "desc" },
        take,
      });
    },
    async window(thread, { minSeq, maxSeq, limit }) {
      return await prisma.message.findMany({
        where: { threadId: thread.threadId, seq: { gte: minSeq, lte: maxSeq } },
        orderBy: { seq: "asc" },
        take: limit,
      });
    },
    async hasOlder(thread, seq) {
      const row = await prisma.message.findFirst({
        where: { threadId: thread.threadId, seq: { lt: seq } },
        select: { id: true },
      });
      return row !== null;
    },
    async lastActivity(_spaceId, threadIds) {
      const latest = new Map<string, Date>();
      if (threadIds.length === 0) return latest;
      const rows = await prisma.message.groupBy({
        by: ["threadId"],
        where: { threadId: { in: [...threadIds] } },
        _max: { createdAt: true },
      });
      for (const row of rows) if (row._max.createdAt) latest.set(row.threadId, row._max.createdAt);
      return latest;
    },
  };
}
