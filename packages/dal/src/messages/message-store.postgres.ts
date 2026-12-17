import type { Db, Prisma } from "@rakazo/db";
import { createThreadMessage, THREAD_LOCK_TRANSACTION_OPTIONS } from "@rakazo/db";
import type { MessageStore, SetPinnedResult, StoredMessageRecord } from "./message-store.js";
import { DuplicateClientNonceError } from "./message-store.js";

const SELECT = {
  id: true,
  threadId: true,
  seq: true,
  role: true,
  blocks: true,
  botId: true,
  authorUserId: true,
  replyToMessageId: true,
  replyQuote: true,
  replyQuotes: true,
  runId: true,
  clientNonce: true,
  pinnedAt: true,
  createdAt: true,
} as const;

/** What the pin rows carry; the pin order is most recently pinned first, then newest sequence. */
const PIN_ORDER = [{ pinnedAt: "desc" }, { seq: "desc" }] as const;

class PinTargetGone extends Error {}

function isUniqueViolation(error: unknown): boolean {
  return (error as { code?: unknown } | null)?.code === "P2002";
}

/**
 * Today's behaviour behind the interface: `messages`, with the thread row held while pins change
 * so the limit check cannot race another pin. Raw SQL (the thread row lock) stays in here.
 */
export function createPostgresMessageStore(prisma: Db): MessageStore {
  async function readPins(client: Prisma.TransactionClient | Db, threadId: string, take: number) {
    return client.message.findMany({
      where: { threadId, pinnedAt: { not: null } },
      orderBy: [...PIN_ORDER],
      take,
      select: SELECT,
    });
  }

  return {
    async append(thread, input) {
      try {
        const created = await createThreadMessage(prisma, {
          threadId: thread.threadId,
          ...input,
        });
        return {
          ...created,
          replyQuotes: created.replyQuotes ?? null,
        } as StoredMessageRecord;
      } catch (error) {
        if (input.clientNonce !== undefined && isUniqueViolation(error)) {
          throw new DuplicateClientNonceError(input.clientNonce);
        }
        throw error;
      }
    },

    async get(thread, messageId) {
      const row = await prisma.message.findFirst({
        where: { id: messageId, threadId: thread.threadId },
        select: SELECT,
      });
      return row ?? undefined;
    },

    getMany(thread, messageIds) {
      if (messageIds.length === 0) return Promise.resolve([]);
      return prisma.message.findMany({
        where: { id: { in: [...messageIds] }, threadId: thread.threadId },
        select: SELECT,
      });
    },

    async findByClientNonce(thread, clientNonce) {
      const row = await prisma.message.findFirst({
        where: { threadId: thread.threadId, clientNonce },
        select: SELECT,
      });
      return row ?? undefined;
    },

    listBefore(thread, { beforeSeq, limit }) {
      return prisma.message.findMany({
        where: {
          threadId: thread.threadId,
          ...(beforeSeq === undefined ? {} : { seq: { lt: beforeSeq } }),
        },
        orderBy: { seq: "desc" },
        take: limit,
        select: SELECT,
      });
    },

    async setBlocks(thread, messageId, blocks) {
      const result = await prisma.message.updateMany({
        where: { id: messageId, threadId: thread.threadId },
        data: { blocks: blocks as Prisma.InputJsonValue },
      });
      return result.count > 0;
    },

    listPinned: (thread, limit) => readPins(prisma, thread.threadId, limit),

    async setPinned(thread, messageId, pinned, rules) {
      const { threadId } = thread;
      return prisma
        .$transaction(async (tx): Promise<SetPinnedResult> => {
          // Serialize the limit check with other pins in this thread and with clearing its history.
          await tx.$queryRaw`SELECT id FROM threads WHERE id = ${threadId} FOR NO KEY UPDATE`;
          const where = { id: messageId, threadId };
          if (!pinned) {
            await tx.message.updateMany({ where, data: { pinnedAt: null } });
            return "ok";
          }
          const row = await tx.message.findFirst({ where, select: SELECT });
          if (!row || !rules.pinnable(row) || (await rules.visible([row])).length === 0) {
            return "not_found";
          }
          if (row.pinnedAt) return "ok";
          const pins = await readPins(tx, threadId, rules.limit);
          if (pins.length === rules.limit) {
            const visible = await rules.visible(pins);
            if (visible.length === rules.limit) return "limit_reached";
            const visibleIds = new Set(visible.map((pin) => pin.id));
            await tx.message.updateMany({
              where: {
                threadId,
                id: { in: pins.filter((pin) => !visibleIds.has(pin.id)).map((pin) => pin.id) },
              },
              data: { pinnedAt: null },
            });
          }
          const result = await tx.message.updateMany({ where, data: { pinnedAt: new Date() } });
          // Roll back any hidden pins already cleared when the message vanished meanwhile.
          if (result.count === 0) throw new PinTargetGone();
          return "ok" as const;
        }, THREAD_LOCK_TRANSACTION_OPTIONS)
        .catch((error: unknown) => {
          if (error instanceof PinTargetGone) return "not_found" as const;
          throw error;
        });
    },
  };
}
