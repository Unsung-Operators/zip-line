import { randomUUID } from "node:crypto";
import { ClientError } from "@rakazo/core";
import type { SubThread } from "@rakazo/db";
import { cleanSubThreadKey, cleanSubThreadTitle, clipSubThreadTitle } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { subThreadIndexItem, subThreadIndexKey } from "../search/chat-directory.dynamodb.js";
import type { SubThreadStore } from "./sub-thread-store.js";
import { createDynamoThreadHistoryStore } from "./thread-history-store.dynamodb.js";

/**
 * Key design. A sub-thread is a thread item: `pk = T#<space>#Thread#<threadId>`, `sk = #`, with
 * `parentThreadId`, `parentMessageId`, `botId` (the bot of the parent's chat, copied at creation),
 * `memberUserId` (the parent's, so a private chat's sub-thread stays that member's), `key`,
 * `title`, `closedAt` and `createdAt` (epoch ms, absent while open), `nextMessageSeq`, `v`.
 * Access patterns:
 * - one sub-thread by id: GetItem;
 * - the sub-threads of a chat, newest first: `gsi1` with `gsi1pk = T#<space>#SubThreads#<parent>`
 *   and `gsi1sk = <createdAt, 15 digits>#<id>`, read backwards; state and key filter the page;
 * - every open sub-thread of the space (sidebar): index items `pk = T#<space>#SubThreadsOpen#all`,
 *   `sk = <createdAt, 15 digits>#<id>`, present only while open and kept in the same
 *   TransactWriteItems as the open/close, then a BatchGetItem of the threads. One partition per
 *   space, bounded by the 500 the sidebar shows;
 * - a key is unique per parent: a marker item `pk = <parent partition>`, `sk = Key#<key>` written
 *   with `attribute_not_exists` in the creating transaction, so racing events with one key find the
 *   same thread.
 * - the search's chat index: an open sub-thread also has a `ChatIndex` item (see
 *   `search/chat-directory.dynamodb.ts`), put in the creating transaction, deleted on close and
 *   re-put on reopen, so the cross-chat search finds the open sub-threads of readable chats.
 * Reopening only clears `closedAt`; the `thread.meta` reopened event belongs to the event store.
 */
const LIST_LIMIT = 200;
const SIDEBAR_LIMIT = 500;
const WIDTH = 15;

type Item = Record<string, unknown>;
type Scope = { spaceId: string; userId: string };

const notFound = () => new ClientError("NOT_FOUND", "Thread not found");
const stamp = (createdAt: number, id: string) => `${String(createdAt).padStart(WIDTH, "0")}#${id}`;
const text = (value: unknown) => (typeof value === "string" ? value : null);

function failed(error: unknown): boolean {
  const name = (error as { name?: string }).name;
  return (
    name === "ConditionalCheckFailedException" ||
    (name === "TransactionCanceledException" &&
      JSON.stringify((error as { CancellationReasons?: unknown }).CancellationReasons).includes(
        "ConditionalCheckFailed",
      ))
  );
}

export function createDynamoSubThreadStore(handle: DynamoHandle): SubThreadStore {
  const history = createDynamoThreadHistoryStore(handle);
  const threadKey = (spaceId: string, threadId: string) => ({
    pk: tenantKey(spaceId, "Thread", threadId),
    sk: SELF_SORT_KEY,
  });
  const openIndexKey = (spaceId: string, createdAt: number, id: string) => ({
    pk: tenantKey(spaceId, "SubThreadsOpen", "all"),
    sk: stamp(createdAt, id),
  });
  const visible = (item: Item, userId: string) =>
    item.memberUserId == null || item.memberUserId === userId;

  function toSubThread(item: Item): SubThread {
    const botId = text(item.botId);
    const parentThreadId = text(item.parentThreadId);
    if (!parentThreadId || !botId) throw new Error("Not a sub-thread of a bot's chat");
    return {
      id: String(item.id),
      parentThreadId,
      parentMessageId: text(item.parentMessageId),
      botId,
      key: text(item.key),
      title: text(item.title),
      closedAt: typeof item.closedAt === "number" ? new Date(item.closedAt) : null,
      createdAt: new Date(item.createdAt as number),
      messageCount: typeof item.nextMessageSeq === "number" ? item.nextMessageSeq : 0,
    };
  }

  async function getItem(spaceId: string, threadId: string): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: threadKey(spaceId, threadId),
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }

  /** A sub-thread item the actor can read, or NOT_FOUND. */
  async function load(actor: Scope, id: string): Promise<Item> {
    const item = await getItem(actor.spaceId, id);
    if (!item || !item.parentThreadId || !visible(item, actor.userId)) throw notFound();
    return item;
  }

  /** The bot's main chat a sub-thread may branch from; a group or outside conversation is not. */
  async function parentChat(spaceId: string, parentThreadId: string): Promise<Item | undefined> {
    const parent = await getItem(spaceId, parentThreadId);
    if (!parent || parent.parentThreadId || parent.groupId || parent.externalConversationId) {
      return undefined;
    }
    return parent.botId || parent.memberBotId ? parent : undefined;
  }

  /** Writes a new sub-thread with its list entries; false when its key is already taken. */
  async function insert(input: {
    spaceId: string;
    userId: string;
    parent: Item;
    parentThreadId: string;
    parentMessageId: string | null;
    key: string | null;
    title: string | null;
  }): Promise<{ id: string } | undefined> {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    const id = randomUUID().replaceAll("-", "");
    const createdAt = Date.now();
    const item: Item = {
      ...threadKey(input.spaceId, id),
      gsi1pk: tenantKey(input.spaceId, "SubThreads", input.parentThreadId),
      gsi1sk: stamp(createdAt, id),
      entity: "Thread",
      id,
      spaceId: input.spaceId,
      userId: input.userId,
      parentThreadId: input.parentThreadId,
      botId: input.parent.botId ?? input.parent.memberBotId,
      nextMessageSeq: 0,
      createdAt,
      v: 1,
      ...(input.parent.memberUserId ? { memberUserId: input.parent.memberUserId } : {}),
      ...(input.parentMessageId ? { parentMessageId: input.parentMessageId } : {}),
      ...(input.key ? { key: input.key } : {}),
      ...(input.title ? { title: input.title } : {}),
    };
    const puts = [
      {
        Put: {
          TableName: handle.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(pk)",
        },
      },
      {
        Put: {
          TableName: handle.table,
          Item: {
            ...openIndexKey(input.spaceId, createdAt, id),
            entity: "SubThreadOpen",
            threadId: id,
          },
        },
      },
      {
        Put: {
          TableName: handle.table,
          Item: subThreadIndexItem(input.spaceId, id, input.parentThreadId),
        },
      },
      ...(input.key
        ? [
            {
              Put: {
                TableName: handle.table,
                Item: {
                  pk: tenantKey(input.spaceId, "Thread", input.parentThreadId),
                  sk: `Key#${input.key}`,
                  entity: "SubThreadKey",
                  threadId: id,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ]
        : []),
    ];
    try {
      await handle.doc.send(new TransactWriteCommand({ TransactItems: puts }));
      return { id };
    } catch (error) {
      if (failed(error)) return undefined;
      throw error;
    }
  }

  /** The thread holding `key` under a parent. */
  async function byKey(spaceId: string, parentThreadId: string, key: string) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: tenantKey(spaceId, "Thread", parentThreadId), sk: `Key#${key}` },
        ConsistentRead: true,
      }),
    );
    return text(result.Item?.threadId) ?? undefined;
  }

  async function setClosed(item: Item, spaceId: string, closed: boolean): Promise<boolean> {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    const createdAt = item.createdAt as number;
    const id = String(item.id);
    try {
      await handle.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Update: {
                TableName: handle.table,
                Key: threadKey(spaceId, id),
                UpdateExpression: closed
                  ? "SET closedAt = :now, v = v + :one"
                  : "REMOVE closedAt SET v = v + :one",
                ConditionExpression: `attribute_exists(pk) AND attribute_exists(parentThreadId) AND ${
                  closed ? "attribute_not_exists(closedAt)" : "attribute_exists(closedAt)"
                }`,
                ExpressionAttributeValues: closed
                  ? { ":now": Date.now(), ":one": 1 }
                  : { ":one": 1 },
              },
            },
            closed
              ? { Delete: { TableName: handle.table, Key: openIndexKey(spaceId, createdAt, id) } }
              : {
                  Put: {
                    TableName: handle.table,
                    Item: {
                      ...openIndexKey(spaceId, createdAt, id),
                      entity: "SubThreadOpen",
                      threadId: id,
                    },
                  },
                },
            closed
              ? { Delete: { TableName: handle.table, Key: subThreadIndexKey(spaceId, id) } }
              : {
                  Put: {
                    TableName: handle.table,
                    Item: subThreadIndexItem(spaceId, id, String(item.parentThreadId)),
                  },
                },
          ],
        }),
      );
      return true;
    } catch (error) {
      if (failed(error)) return false;
      throw error;
    }
  }

  async function children(actor: Scope, parentThreadId: string): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :g",
          ExpressionAttributeValues: {
            ":g": tenantKey(actor.spaceId, "SubThreads", parentThreadId),
          },
          ScanIndexForward: false,
          ExclusiveStartKey: start,
        }),
      );
      found.push(...(result.Items ?? []).filter((item) => visible(item, actor.userId)));
      start = result.LastEvaluatedKey;
    } while (start);
    return found;
  }

  return {
    async create(actor, input) {
      const parent = await parentChat(actor.spaceId, input.parentThreadId);
      if (!parent || !visible(parent, actor.userId)) throw notFound();
      if (input.parentMessageId) {
        const seq = await history.seqOf(
          { spaceId: actor.spaceId, threadId: input.parentThreadId },
          input.parentMessageId,
        );
        if (seq === undefined) {
          throw new ClientError("BAD_REQUEST", "That message is not in this chat");
        }
      }
      const created = await insert({
        spaceId: actor.spaceId,
        userId: actor.userId,
        parent,
        parentThreadId: input.parentThreadId,
        parentMessageId: input.parentMessageId ?? null,
        key: cleanSubThreadKey(input.key),
        title: cleanSubThreadTitle(input.title),
      });
      if (!created) throw new ClientError("CONFLICT", "A thread with this key already exists");
      return toSubThread((await getItem(actor.spaceId, created.id)) as Item);
    },

    async get(actor, id) {
      return toSubThread(await load(actor, id));
    },

    async list(actor, input) {
      const state = input.state ?? "open";
      const rows = (await children(actor, input.parentThreadId)).filter(
        (item) =>
          (state === "all" || (state === "open") === (item.closedAt === undefined)) &&
          (!input.key || item.key === input.key),
      );
      return rows.slice(0, LIST_LIMIT).map(toSubThread);
    },

    async listOpen(actor) {
      const { QueryCommand, BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
      const threads: SubThread[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": tenantKey(actor.spaceId, "SubThreadsOpen", "all") },
            ScanIndexForward: false,
            Limit: 100,
            ExclusiveStartKey: start,
          }),
        );
        start = page.LastEvaluatedKey;
        const ids = (page.Items ?? []).map((entry) => String(entry.threadId));
        if (ids.length === 0) continue;
        const got = await handle.doc.send(
          new BatchGetCommand({
            RequestItems: {
              [handle.table]: {
                Keys: ids.map((id) => threadKey(actor.spaceId, id)),
                ConsistentRead: true,
              },
            },
          }),
        );
        const byId = new Map(
          (got.Responses?.[handle.table] ?? []).map((item) => [String(item.id), item]),
        );
        for (const id of ids) {
          const item = byId.get(id);
          if (item && item.closedAt === undefined && visible(item, actor.userId)) {
            threads.push(toSubThread(item));
          }
        }
      } while (start && threads.length < SIDEBAR_LIMIT);
      return threads.slice(0, SIDEBAR_LIMIT);
    },

    async rename(actor, id, title) {
      await load(actor, id);
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const clean = cleanSubThreadTitle(title);
      const result = await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: threadKey(actor.spaceId, id),
          UpdateExpression: clean
            ? "SET title = :t, v = v + :one"
            : "REMOVE title SET v = v + :one",
          ExpressionAttributeValues: clean ? { ":t": clean, ":one": 1 } : { ":one": 1 },
          ReturnValues: "ALL_NEW",
        }),
      );
      return toSubThread(result.Attributes as Item);
    },

    async close(actor, id) {
      const item = await load(actor, id);
      if (item.closedAt === undefined) await setClosed(item, actor.spaceId, true);
      return toSubThread((await getItem(actor.spaceId, id)) as Item);
    },

    async reopen(actor, id) {
      const item = await load(actor, id);
      if (item.closedAt !== undefined) await setClosed(item, actor.spaceId, false);
      return toSubThread((await getItem(actor.spaceId, id)) as Item);
    },

    async openForWork(input) {
      const parent = await parentChat(input.spaceId, input.parentThreadId);
      if (!parent) throw notFound();
      const key = input.key?.trim() || null;
      if (key) {
        cleanSubThreadKey(key);
        const existing = await byKey(input.spaceId, input.parentThreadId, key);
        if (existing) return { id: existing, created: false };
      }
      const created = await insert({
        spaceId: input.spaceId,
        userId: input.userId,
        parent,
        parentThreadId: input.parentThreadId,
        parentMessageId: null,
        key,
        title: clipSubThreadTitle(input.title),
      });
      if (created) return { id: created.id, created: true };
      const winner = key ? await byKey(input.spaceId, input.parentThreadId, key) : undefined;
      if (!winner) throw new Error("Could not open a thread for this work");
      return { id: winner, created: false };
    },

    async closeForWork(input) {
      const item = await getItem(input.spaceId, input.threadId);
      if (!item?.parentThreadId || item.closedAt !== undefined) return false;
      return setClosed(item, input.spaceId, true);
    },
  };
}
