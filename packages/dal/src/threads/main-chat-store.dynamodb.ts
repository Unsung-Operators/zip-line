import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { chatIndexItem, chatIndexKey } from "../search/chat-directory.dynamodb.js";
import type { MainChatKey, MainChatStore } from "./main-chat-store.js";

/**
 * Key design. A main chat is a thread item like a sub-thread's: `pk = T#<space>#Thread#<id>`,
 * `sk = #`, with `userId`, `nextMessageSeq`, `createdAt`, `v` and what makes it main:
 * `botId` (a shared bot chat), `groupId` (a group chat), or `memberBotId` + `memberUserId` (one
 * member's private chat). Access patterns:
 * - the chat of a bot, group or member: a marker item `pk = T#<space>#MainChat#<kind>-<key>`,
 *   `sk = #`, holding `threadId`. It is written with `attribute_not_exists` in the same
 *   TransactWriteItems as the thread item, so two racing creators settle on one chat and the
 *   loser reads the winner's marker (this replaces the unique indexes of Postgres);
 * - the search's chat index: the chat's `ChatIndex` item (see `search/chat-directory.dynamodb.ts`)
 *   is put in that same transaction, so a chat is never searchable half-made. Rename, archive and
 *   group membership changes reach it through `syncChatIndex`.
 * A creation is three items, far under the 100-item transaction cap.
 */

type Item = Record<string, unknown>;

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

const markerKey = (spaceId: string, key: MainChatKey) => ({
  pk: tenantKey(
    spaceId,
    "MainChat",
    "botId" in key
      ? `bot-${key.botId}`
      : "groupId" in key
        ? `group-${key.groupId}`
        : `member-${key.memberBotId}-${key.memberUserId}`,
  ),
  sk: SELF_SORT_KEY,
});

export function createDynamoMainChatStore(handle: DynamoHandle): MainChatStore {
  async function marked(spaceId: string, key: MainChatKey): Promise<string | null> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: markerKey(spaceId, key),
        ConsistentRead: true,
      }),
    );
    return text(result.Item?.threadId);
  }

  /** Writes the chat, its marker and its index item together; false when the key was taken. */
  async function create(input: {
    spaceId: string;
    userId: string;
    key: MainChatKey;
    name: string;
    groupBotIds?: string[];
  }): Promise<{ id: string; created: boolean }> {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    const existing = await marked(input.spaceId, input.key);
    if (existing) return { id: existing, created: false };
    const id = randomUUID().replaceAll("-", "");
    const owner = "botId" in input.key ? input.key : "groupId" in input.key ? input.key : null;
    const member = "memberBotId" in input.key ? input.key : null;
    try {
      await handle.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: handle.table,
                Item: {
                  pk: tenantKey(input.spaceId, "Thread", id),
                  sk: SELF_SORT_KEY,
                  entity: "Thread",
                  id,
                  spaceId: input.spaceId,
                  userId: input.userId,
                  nextMessageSeq: 0,
                  createdAt: Date.now(),
                  v: 1,
                  ...owner,
                  ...member,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: handle.table,
                Item: {
                  ...markerKey(input.spaceId, input.key),
                  entity: "MainChat",
                  v: 1,
                  threadId: id,
                },
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
            {
              Put: {
                TableName: handle.table,
                Item: chatIndexItem({
                  spaceId: input.spaceId,
                  threadId: id,
                  name: input.name,
                  ...owner,
                  ...(member
                    ? { memberBotId: member.memberBotId, memberUserId: member.memberUserId }
                    : {}),
                  ...(input.groupBotIds ? { groupBotIds: input.groupBotIds } : {}),
                }),
              },
            },
          ],
        }),
      );
      return { id, created: true };
    } catch (error) {
      if (!failed(error)) throw error;
      const winner = await marked(input.spaceId, input.key);
      if (!winner) throw error;
      return { id: winner, created: false };
    }
  }

  return {
    createBotChat: (input) =>
      create({
        spaceId: input.spaceId,
        userId: input.userId,
        key: { botId: input.botId },
        name: input.name,
      }),
    createGroupChat: (input) =>
      create({
        spaceId: input.spaceId,
        userId: input.userId,
        key: { groupId: input.groupId },
        name: input.name,
        groupBotIds: input.botIds,
      }),
    async ensureMemberChats(input) {
      const chats = new Map<string, string>();
      for (const bot of input.bots) {
        const made = await create({
          spaceId: input.spaceId,
          userId: input.userId,
          key: { memberBotId: bot.id, memberUserId: input.userId },
          name: bot.name,
        });
        chats.set(bot.id, made.id);
      }
      return chats;
    },
    find: (spaceId, key) => marked(spaceId, key),
    async syncChatIndex(input) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const sets: string[] = [];
      const names: Record<string, string> = {};
      const values: Record<string, unknown> = {};
      const set = (field: string, value: unknown) => {
        sets.push(`#${field} = :${field}`);
        names[`#${field}`] = field;
        values[`:${field}`] = value;
      };
      if (input.name !== undefined) set("name", input.name);
      if (input.archived !== undefined) set("archived", input.archived);
      if (input.groupBotIds !== undefined) set("groupBotIds", input.groupBotIds);
      if (sets.length === 0) return;
      try {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: chatIndexKey(input.spaceId, input.threadId),
            UpdateExpression: `SET ${sets.join(", ")}`,
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
          }),
        );
      } catch (error) {
        if (!failed(error)) throw error;
        // No index item (a chat made before the index existed): nothing to keep in step.
      }
    },
  };
}
