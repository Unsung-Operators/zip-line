import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type { HistoryMessage, ThreadHistoryStore } from "./thread-history-store.js";

/**
 * Key design. A message is a child of its thread's partition: `pk = T#<space>#Thread#<threadId>`,
 * `sk = Msg#<seq, zero-padded to 10 digits>`, so one Query returns messages in sequence order.
 * It carries the message's fields (`id`, `seq`, `role`, `blocks`, ...; `createdAt` is epoch ms)
 * and `gsi1pk = T#<space>#Message#<messageId>` so a message id resolves to its sequence without
 * a scan. Access patterns:
 * - page before a cursor / around a message: Query on `pk` with `sk BETWEEN`, `Limit`, direction;
 * - "is there anything older": the same Query with `Limit 1`;
 * - a message's sequence by id: Query `gsi1` on `gsi1pk`, then check the thread matches;
 * - last activity per chat: one `Limit 1` backwards Query per chat (callers pass at most a few
 *   hundred chats), reading `createdAt` of its newest message.
 */
const SEQ_DIGITS = 10;
const padSeq = (seq: number) => `Msg#${String(seq).padStart(SEQ_DIGITS, "0")}`;

function toMessage(item: Record<string, unknown>): HistoryMessage {
  const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string) : null);
  return {
    id: item.id as string,
    threadId: item.threadId as string,
    seq: item.seq as number,
    role: item.role as string,
    blocks: (item.blocks ?? []) as HistoryMessage["blocks"],
    botId: text("botId"),
    authorUserId: text("authorUserId"),
    replyToMessageId: text("replyToMessageId"),
    replyQuote: text("replyQuote"),
    replyQuotes: (item.replyQuotes ?? null) as HistoryMessage["replyQuotes"],
    runId: text("runId"),
    clientNonce: text("clientNonce"),
    createdAt: new Date(item.createdAt as number),
  };
}

export function createDynamoThreadHistoryStore(handle: DynamoHandle): ThreadHistoryStore {
  const partition = (thread: { spaceId: string; threadId: string }) =>
    tenantKey(thread.spaceId, "Thread", thread.threadId);

  async function range(
    thread: { spaceId: string; threadId: string },
    lo: number,
    hi: number,
    options: { limit: number; forward: boolean },
  ) {
    if (hi < lo) return [];
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :lo AND :hi",
        ExpressionAttributeValues: {
          ":pk": partition(thread),
          ":lo": padSeq(lo),
          ":hi": padSeq(hi),
        },
        ScanIndexForward: options.forward,
        Limit: options.limit,
        ConsistentRead: true,
      }),
    );
    return result.Items ?? [];
  }

  return {
    async seqOf(thread, messageId) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :g",
          ExpressionAttributeValues: { ":g": tenantKey(thread.spaceId, "Message", messageId) },
        }),
      );
      const found = result.Items?.find((item) => item.threadId === thread.threadId);
      return typeof found?.seq === "number" ? found.seq : undefined;
    },
    async pageBefore(thread, { before, take }) {
      const items = await range(thread, 0, (before ?? 10 ** SEQ_DIGITS) - 1, {
        limit: take,
        forward: false,
      });
      return items.map(toMessage);
    },
    async window(thread, { minSeq, maxSeq, limit }) {
      const items = await range(thread, Math.max(0, minSeq), maxSeq, { limit, forward: true });
      return items.map(toMessage);
    },
    async hasOlder(thread, seq) {
      return (await range(thread, 0, seq - 1, { limit: 1, forward: false })).length > 0;
    },
    async lastActivity(spaceId, threadIds) {
      const latest = new Map<string, Date>();
      await Promise.all(
        threadIds.map(async (threadId) => {
          const [newest] = await range({ spaceId, threadId }, 0, 10 ** SEQ_DIGITS - 1, {
            limit: 1,
            forward: false,
          });
          if (typeof newest?.createdAt === "number")
            latest.set(threadId, new Date(newest.createdAt));
        }),
      );
      return latest;
    },
  };
}

/** The key a message item is written under; the message writer and test fixtures share it. */
export function historyMessageKeys(
  thread: { spaceId: string; threadId: string },
  message: { id: string; seq: number },
) {
  return {
    pk: tenantKey(thread.spaceId, "Thread", thread.threadId),
    sk: padSeq(message.seq),
    gsi1pk: tenantKey(thread.spaceId, "Message", message.id),
    gsi1sk: "#",
  };
}
