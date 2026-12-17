import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { createDynamoThreadHistoryStore } from "./thread-history-store.dynamodb.js";
import type { ThreadUnreadStore } from "./thread-unread-store.js";

/**
 * Key design: the same member read-state item `ThreadReadStore` keeps (`pk = T#<space>#Thread#
 * <threadId>`, `sk = Read#<userId>`). Access patterns:
 * - mark unread from a message: resolve the message's sequence through the history store (a
 *   `gsi1` lookup), then one UpdateItem that sets `unread` and moves `lastReadSeq` to `seq - 1`;
 * - fan-out: one UpdateItem per recipient (`unread = true`, `lastReadSeq` only when the state is
 *   new), at most a few at a time. No scan, no member list is read: the caller passes recipients.
 */
const WRITES_AT_ONCE = 25;

export function createDynamoThreadUnreadStore(handle: DynamoHandle): ThreadUnreadStore {
  const history = createDynamoThreadHistoryStore(handle);
  const key = (thread: { spaceId: string; threadId: string }, userId: string) => ({
    pk: tenantKey(thread.spaceId, "Thread", thread.threadId),
    sk: childSortKey("Read", userId),
  });

  async function threadExists(thread: { spaceId: string; threadId: string }) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: tenantKey(thread.spaceId, "Thread", thread.threadId), sk: SELF_SORT_KEY },
        ConsistentRead: true,
      }),
    );
    return result.Item !== undefined;
  }

  async function write(
    thread: { spaceId: string; threadId: string },
    userId: string,
    cursor: { seq: number; overwrite: boolean },
  ) {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const lastRead = cursor.overwrite ? "#l = :seq" : "#l = if_not_exists(#l, :seq)";
    await handle.doc.send(
      new UpdateCommand({
        TableName: handle.table,
        Key: key(thread, userId),
        UpdateExpression: `SET #u = :yes, ${lastRead}, #e = :entity, #v = if_not_exists(#v, :zero) + :one`,
        ExpressionAttributeNames: {
          "#u": "unread",
          "#l": "lastReadSeq",
          "#e": "entity",
          "#v": "v",
        },
        ExpressionAttributeValues: {
          ":yes": true,
          ":seq": cursor.seq,
          ":entity": "ThreadRead",
          ":zero": 0,
          ":one": 1,
        },
      }),
    );
  }

  return {
    async markUnreadFrom(reader, messageId) {
      const seq = await history.seqOf(reader, messageId);
      if (seq === undefined) return false;
      await write(reader, reader.userId, { seq: seq - 1, overwrite: true });
      return true;
    },
    async markUnreadForMembers(thread, { seq, recipients }) {
      const unique = [...new Set(recipients)];
      if (unique.length === 0 || !(await threadExists(thread))) return;
      for (let from = 0; from < unique.length; from += WRITES_AT_ONCE) {
        await Promise.all(
          unique
            .slice(from, from + WRITES_AT_ONCE)
            .map((userId) => write(thread, userId, { seq: seq - 1, overwrite: false })),
        );
      }
    },
  };
}
