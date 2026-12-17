import type { BatchGetCommandOutput } from "@aws-sdk/lib-dynamodb";
import { resolveMarkReadAdvance } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { ThreadReader, ThreadReadStore } from "./thread-read-store.js";

/**
 * Key design. The thread item is `pk = T#<space>#Thread#<threadId>`, `sk = #`, and carries
 * `nextMessageSeq` (written by the thread store). A member's read state is a child of it in the
 * same partition: `sk = Read#<userId>` with `unread`, `lastReadSeq`, `snoozedUntil` (epoch ms,
 * absent when not snoozed) and `v`. Access patterns:
 * - read or change one member's state: GetItem/UpdateItem on that key;
 * - who is snoozing: BatchGetItem of the known members' keys (no scan, no index);
 * - mark read: read the thread and the state, decide with the shared pure rule, then write with
 *   `v = :v` so a concurrent change (a Mark as Unread from another tab) retries instead of being
 *   lost. This replaces the Postgres thread row lock.
 */
const READ = "Read";
const NAMES = {
  "#u": "unread",
  "#l": "lastReadSeq",
  "#z": "snoozedUntil",
  "#v": "v",
  "#e": "entity",
};
const MAX_ATTEMPTS = 8;

function failed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

export function createDynamoThreadReadStore(handle: DynamoHandle): ThreadReadStore {
  const threadKey = (ref: { spaceId: string; threadId: string }) => ({
    pk: tenantKey(ref.spaceId, "Thread", ref.threadId),
    sk: SELF_SORT_KEY,
  });
  const readKey = (reader: ThreadReader) => ({
    pk: tenantKey(reader.spaceId, "Thread", reader.threadId),
    sk: childSortKey(READ, reader.userId),
  });

  async function latestSeq(reader: ThreadReader): Promise<number | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: threadKey(reader), ConsistentRead: true }),
    );
    const next = result.Item?.nextMessageSeq;
    return typeof next === "number" ? next - 1 : undefined;
  }

  async function item(reader: ThreadReader) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: readKey(reader), ConsistentRead: true }),
    );
    return result.Item;
  }

  /** One conditional write; false when the condition did not hold. */
  async function update(
    reader: ThreadReader,
    expression: string,
    condition: string | undefined,
    values: Record<string, unknown>,
  ): Promise<boolean> {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const text = `${expression} ${condition ?? ""}`;
    const names = Object.fromEntries(
      Object.entries(NAMES).filter(([alias]) => new RegExp(`${alias}(?![0-9a-z])`).test(text)),
    );
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: readKey(reader),
          UpdateExpression: expression,
          ...(condition ? { ConditionExpression: condition } : {}),
          ExpressionAttributeNames: names,
          ExpressionAttributeValues: Object.fromEntries(
            Object.entries({ ":one": 1, ":zero": 0, ...values }).filter(([alias]) =>
              new RegExp(`${alias}(?![0-9a-zA-Z])`).test(text),
            ),
          ),
        }),
      );
      return true;
    } catch (error) {
      if (failed(error)) return false;
      throw error;
    }
  }

  /** Creates the state for someone who had read everything, then applies `set`. */
  const upsert = (reader: ThreadReader, latest: number, set: string, values: object) =>
    update(
      reader,
      `SET ${set}, #l = if_not_exists(#l, :latest)${set.includes("#u") ? "" : ", #u = if_not_exists(#u, :no)"}, #e = :entity, #v = if_not_exists(#v, :zero) + :one`,
      undefined,
      { ":latest": latest, ":no": false, ":entity": "ThreadRead", ...values },
    );

  return {
    async get(reader) {
      const found = await item(reader);
      if (!found) return undefined;
      return {
        unread: found.unread === true,
        lastReadSeq: typeof found.lastReadSeq === "number" ? found.lastReadSeq : -1,
        snoozedUntil: typeof found.snoozedUntil === "number" ? new Date(found.snoozedUntil) : null,
      };
    },

    async markRead(reader, options = {}) {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const latest = await latestSeq(reader);
        if (latest === undefined) return null;
        const found = await item(reader);
        const snoozedUntil = typeof found?.snoozedUntil === "number" ? found.snoozedUntil : null;
        const woke = snoozedUntil !== null && snoozedUntil <= Date.now();
        const advance = resolveMarkReadAdvance({
          latestSeq: latest,
          read: found
            ? {
                unread: found.unread === true,
                woke,
                lastReadSeq: typeof found.lastReadSeq === "number" ? found.lastReadSeq : -1,
              }
            : null,
          displayedSeq: options.displayedSeq,
        });
        if (advance.noop) return advance.unreadAfterSeq;
        const sets = ["#l = :seq", "#v = #v + :one"];
        if (advance.clearUnread) sets.push("#u = :no");
        const removes = woke ? " REMOVE #z" : "";
        const written = await update(reader, `SET ${sets.join(", ")}${removes}`, "#v = :v", {
          ":seq": advance.seq,
          ":no": false,
          ":v": found?.v ?? 0,
        });
        // A concurrent change landed between the read and the write: decide again.
        if (written) return advance.unreadAfterSeq;
      }
      throw new Error("Could not mark the chat read: its read state kept changing.");
    },

    async setUnread(reader, unread) {
      if (!unread) {
        await update(reader, "SET #u = :no, #v = #v + :one", "attribute_exists(pk) AND #u = :yes", {
          ":no": false,
          ":yes": true,
        });
        return;
      }
      const latest = await latestSeq(reader);
      if (latest === undefined) return;
      await upsert(reader, latest, "#u = :yes", { ":yes": true });
    },

    async setSnooze(reader, until) {
      if (!until) {
        await update(reader, "REMOVE #z SET #v = #v + :one", "attribute_exists(pk)", {});
        return;
      }
      const latest = await latestSeq(reader);
      if (latest === undefined) return;
      await upsert(reader, latest, "#z = :until", { ":until": until.getTime() });
    },

    async membersSnoozing(thread, userIds) {
      const snoozing = new Set<string>();
      if (userIds.length === 0) return snoozing;
      const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
      const now = Date.now();
      const unique = [...new Set(userIds)];
      for (let from = 0; from < unique.length; from += 100) {
        const chunk = unique.slice(from, from + 100);
        let keys: Array<Record<string, unknown>> | undefined = chunk.map((userId) =>
          readKey({ ...thread, userId }),
        );
        while (keys && keys.length > 0) {
          const result: BatchGetCommandOutput = await handle.doc.send(
            new BatchGetCommand({
              RequestItems: { [handle.table]: { Keys: keys, ConsistentRead: true } },
            }),
          );
          for (const row of result.Responses?.[handle.table] ?? []) {
            if (typeof row.snoozedUntil === "number" && row.snoozedUntil > now) {
              snoozing.add(String(row.sk).slice(READ.length + 1));
            }
          }
          keys = result.UnprocessedKeys?.[handle.table]?.Keys;
        }
      }
      return snoozing;
    },
  };
}
