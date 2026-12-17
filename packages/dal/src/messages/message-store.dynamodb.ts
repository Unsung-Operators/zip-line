import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type {
  MessageStore,
  MessageThreadRef,
  SetPinnedResult,
  StoredMessageRecord,
} from "./message-store.js";
import { DuplicateClientNonceError } from "./message-store.js";

/**
 * Key design. Everything of a thread shares one partition, `pk = T#<space>#Thread#<threadId>`
 * (the thread item itself is `sk = #`, which holds `nextMessageSeq` and `pinCount`):
 *
 * | item            | sk                              | access pattern it serves                    |
 * | --------------- | ------------------------------- | ------------------------------------------- |
 * | message         | `Msg#<seq, 10 digits>`          | page by sequence: one Query, either order   |
 * | id pointer      | `MsgId#<messageId>`             | get a message by id (pointer, then GetItem) |
 * | nonce pointer   | `Nonce#<clientNonce>`           | find a retried send; its put also rejects it |
 * | pin pointer     | `Pin#<pinnedAt ms, 15>#<seq>`   | pinned list, newest pin first: Query, reverse |
 *
 * Zero-padded numbers make the sort keys order as numbers. A message item carries `id`, `seq`,
 * `role`, `blocks` (attachments are blocks of it), the reply and author fields, `pinnedAt` (epoch
 * ms, only while pinned), `createdAt` (epoch ms) and `v`. Append is one TransactWriteItems: the
 * thread counter moves from the value just read to the next one, and the message and its
 * pointers are put in the same write, so a sequence is never skipped or reused; a lost race reads
 * the counter again. Pin and unpin are one transaction each over the message, its pin pointer and
 * `pinCount`, and a pin is conditional on `pinCount < limit`, which replaces the Postgres thread
 * row lock. A message item is at most 400 KB (the DynamoDB item limit); larger bodies belong in
 * the artifact store, as attachments already do. Nothing is scanned.
 */
const MESSAGE = "Msg";
const MESSAGE_ID = "MsgId";
const NONCE = "Nonce";
const PIN = "Pin";
const MAX_ATTEMPTS = 8;
const SEQ_WIDTH = 10;
const PIN_TIME_WIDTH = 15;

const pad = (value: number, width: number) => String(value).padStart(width, "0");
const messageSk = (seq: number) => `${MESSAGE}#${pad(seq, SEQ_WIDTH)}`;
const pinSk = (pinnedAt: number, seq: number) =>
  `${PIN}#${pad(pinnedAt, PIN_TIME_WIDTH)}#${pad(seq, SEQ_WIDTH)}`;

type Item = Record<string, unknown>;

function cancelled(error: unknown): boolean {
  return (error as { name?: string }).name === "TransactionCanceledException";
}

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

function text(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function toRecord(threadId: string, item: Item): StoredMessageRecord {
  return {
    id: String(item.id),
    threadId,
    seq: Number(item.seq),
    role: String(item.role),
    blocks: item.blocks as StoredMessageRecord["blocks"],
    botId: text(item.botId),
    authorUserId: text(item.authorUserId),
    replyToMessageId: text(item.replyToMessageId),
    replyQuote: text(item.replyQuote),
    replyQuotes: (item.replyQuotes ?? null) as StoredMessageRecord["replyQuotes"],
    runId: text(item.runId),
    clientNonce: text(item.clientNonce),
    pinnedAt: typeof item.pinnedAt === "number" ? new Date(item.pinnedAt) : null,
    createdAt: new Date(Number(item.createdAt)),
  };
}

export function createDynamoMessageStore(handle: DynamoHandle): MessageStore {
  const pk = (thread: MessageThreadRef) => {
    if (!thread.spaceId) throw new Error("MessageStore on dynamodb needs the thread's spaceId.");
    return tenantKey(thread.spaceId, "Thread", thread.threadId);
  };

  async function getItem(thread: MessageThreadRef, sk: string): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: pk(thread), sk },
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }

  async function bySeq(thread: MessageThreadRef, seq: number) {
    const item = await getItem(thread, messageSk(seq));
    return item ? toRecord(thread.threadId, item) : undefined;
  }

  async function viaPointer(thread: MessageThreadRef, sk: string) {
    const pointer = await getItem(thread, sk);
    return typeof pointer?.seq === "number" ? bySeq(thread, pointer.seq) : undefined;
  }

  const transact = async (items: NonNullable<unknown>[]) => {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    await handle.doc.send(new TransactWriteCommand({ TransactItems: items as never[] }));
  };

  async function unpin(thread: MessageThreadRef, message: StoredMessageRecord): Promise<boolean> {
    if (!message.pinnedAt) return true;
    try {
      await transact([
        {
          Update: {
            TableName: handle.table,
            Key: { pk: pk(thread), sk: messageSk(message.seq) },
            UpdateExpression: "REMOVE #p SET #v = #v + :one",
            ConditionExpression: "#p = :pinned",
            ExpressionAttributeNames: { "#p": "pinnedAt", "#v": "v" },
            ExpressionAttributeValues: { ":pinned": message.pinnedAt.getTime(), ":one": 1 },
          },
        },
        {
          Delete: {
            TableName: handle.table,
            Key: { pk: pk(thread), sk: pinSk(message.pinnedAt.getTime(), message.seq) },
          },
        },
        {
          Update: {
            TableName: handle.table,
            Key: { pk: pk(thread), sk: SELF_SORT_KEY },
            UpdateExpression: "ADD #c :minus",
            ExpressionAttributeNames: { "#c": "pinCount" },
            ExpressionAttributeValues: { ":minus": -1 },
          },
        },
      ]);
      return true;
    } catch (error) {
      if (cancelled(error)) return false;
      throw error;
    }
  }

  const store: MessageStore = {
    async append(thread, input) {
      const base = pk(thread);
      if (input.clientNonce !== undefined) {
        const existing = await getItem(thread, `${NONCE}#${input.clientNonce}`);
        if (existing) throw new DuplicateClientNonceError(input.clientNonce);
      }
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const header = await getItem(thread, SELF_SORT_KEY);
        if (!header) throw new Error(`Thread ${thread.threadId} not found.`);
        const seq = typeof header.nextMessageSeq === "number" ? header.nextMessageSeq : 0;
        const now = Date.now();
        const id = randomUUID().replaceAll("-", "");
        const item: Item = {
          pk: base,
          sk: messageSk(seq),
          entity: "Message",
          v: 0,
          id,
          seq,
          role: input.role,
          blocks: input.blocks,
          createdAt: now,
          ...(input.botId !== undefined ? { botId: input.botId } : {}),
          ...(input.authorUserId !== undefined ? { authorUserId: input.authorUserId } : {}),
          ...(input.replyToMessageId !== undefined
            ? { replyToMessageId: input.replyToMessageId }
            : {}),
          ...(input.replyQuote !== undefined ? { replyQuote: input.replyQuote } : {}),
          ...(input.replyQuotes ? { replyQuotes: input.replyQuotes } : {}),
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.clientNonce !== undefined ? { clientNonce: input.clientNonce } : {}),
        };
        const absent = { ConditionExpression: "attribute_not_exists(pk)" };
        const items: NonNullable<unknown>[] = [
          {
            Update: {
              TableName: handle.table,
              Key: { pk: base, sk: SELF_SORT_KEY },
              UpdateExpression: "SET #n = :next",
              ConditionExpression:
                header.nextMessageSeq === undefined
                  ? "attribute_exists(pk) AND attribute_not_exists(#n)"
                  : "#n = :seen",
              ExpressionAttributeNames: { "#n": "nextMessageSeq" },
              ExpressionAttributeValues: {
                ":next": seq + 1,
                ...(header.nextMessageSeq === undefined ? {} : { ":seen": seq }),
              },
            },
          },
          { Put: { TableName: handle.table, Item: item, ...absent } },
          {
            Put: {
              TableName: handle.table,
              Item: { pk: base, sk: `${MESSAGE_ID}#${id}`, entity: "MessageId", seq },
              ...absent,
            },
          },
        ];
        if (input.clientNonce !== undefined) {
          items.push({
            Put: {
              TableName: handle.table,
              Item: { pk: base, sk: `${NONCE}#${input.clientNonce}`, entity: "MessageNonce", seq },
              ...absent,
            },
          });
        }
        try {
          await transact(items);
          return toRecord(thread.threadId, item);
        } catch (error) {
          if (!cancelled(error)) throw error;
          const reasons = (error as { CancellationReasons?: Array<{ Code?: string }> })
            .CancellationReasons;
          if (input.clientNonce !== undefined && reasons?.[3]?.Code === "ConditionalCheckFailed") {
            throw new DuplicateClientNonceError(input.clientNonce);
          }
          // The counter moved under us: read it again and take the next number.
        }
      }
      throw new Error("Could not append the message: the thread's sequence kept changing.");
    },

    get: (thread, messageId) => viaPointer(thread, `${MESSAGE_ID}#${messageId}`),

    async getMany(thread, messageIds) {
      const found = await Promise.all([...new Set(messageIds)].map((id) => store.get(thread, id)));
      return found.flatMap((message) => (message ? [message] : []));
    },

    findByClientNonce: (thread, clientNonce) => viaPointer(thread, `${NONCE}#${clientNonce}`),

    async listBefore(thread, { beforeSeq, limit }) {
      if (limit <= 0 || (beforeSeq !== undefined && beforeSeq <= 0)) return [];
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND sk BETWEEN :lo AND :hi",
          ExpressionAttributeValues: {
            ":pk": pk(thread),
            ":lo": messageSk(0),
            ":hi": messageSk(beforeSeq === undefined ? 10 ** SEQ_WIDTH - 1 : beforeSeq - 1),
          },
          ScanIndexForward: false,
          Limit: limit,
          ConsistentRead: true,
        }),
      );
      return (result.Items ?? []).map((item) => toRecord(thread.threadId, item));
    },

    async setBlocks(thread, messageId, blocks) {
      const message = await store.get(thread, messageId);
      if (!message) return false;
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: { pk: pk(thread), sk: messageSk(message.seq) },
            UpdateExpression: "SET #b = :blocks, #v = #v + :one",
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: { "#b": "blocks", "#v": "v" },
            ExpressionAttributeValues: { ":blocks": blocks, ":one": 1 },
          }),
        );
        return true;
      } catch (error) {
        if (conditionFailed(error)) return false;
        throw error;
      }
    },

    async listPinned(thread, limit) {
      if (limit <= 0) return [];
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :pin)",
          ExpressionAttributeValues: { ":pk": pk(thread), ":pin": `${PIN}#` },
          ScanIndexForward: false,
          Limit: limit,
          ConsistentRead: true,
        }),
      );
      const messages = await Promise.all(
        (result.Items ?? []).map((pointer) => bySeq(thread, Number(pointer.seq))),
      );
      return messages.flatMap((message) => (message ? [message] : []));
    },

    async setPinned(thread, messageId, pinned, rules): Promise<SetPinnedResult> {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const message = await store.get(thread, messageId);
        if (!pinned) {
          if (!message?.pinnedAt || (await unpin(thread, message))) return "ok";
          continue;
        }
        if (!message || !rules.pinnable(message) || (await rules.visible([message])).length === 0) {
          return "not_found";
        }
        if (message.pinnedAt) return "ok";
        const pins = await store.listPinned(thread, rules.limit);
        if (pins.length === rules.limit) {
          const visible = await rules.visible(pins);
          if (visible.length === rules.limit) return "limit_reached";
          const visibleIds = new Set(visible.map((pin) => pin.id));
          for (const hidden of pins.filter((pin) => !visibleIds.has(pin.id))) {
            await unpin(thread, hidden);
          }
        }
        // A newer pin sorts first even within the same millisecond as another.
        const pinnedAt = Date.now();
        try {
          await transact([
            {
              Update: {
                TableName: handle.table,
                Key: { pk: pk(thread), sk: messageSk(message.seq) },
                UpdateExpression: "SET #p = :at, #v = #v + :one",
                ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(#p)",
                ExpressionAttributeNames: { "#p": "pinnedAt", "#v": "v" },
                ExpressionAttributeValues: { ":at": pinnedAt, ":one": 1 },
              },
            },
            {
              Put: {
                TableName: handle.table,
                Item: {
                  pk: pk(thread),
                  sk: pinSk(pinnedAt, message.seq),
                  entity: "MessagePin",
                  seq: message.seq,
                },
              },
            },
            {
              Update: {
                TableName: handle.table,
                Key: { pk: pk(thread), sk: SELF_SORT_KEY },
                UpdateExpression: "ADD #c :one",
                ConditionExpression:
                  "attribute_exists(pk) AND (attribute_not_exists(#c) OR #c < :limit)",
                ExpressionAttributeNames: { "#c": "pinCount" },
                ExpressionAttributeValues: { ":one": 1, ":limit": rules.limit },
              },
            },
          ]);
          return "ok";
        } catch (error) {
          if (!cancelled(error)) throw error;
          // Another pin took the room or changed this message: decide again.
        }
      }
      throw new Error("Could not change the pin: the thread's pins kept changing.");
    },
  };
  return store;
}
