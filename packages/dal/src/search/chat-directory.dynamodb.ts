import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type { ChatDirectory, SearchableChat } from "./message-search-store.js";

/**
 * Key design. The chats of a space a search may read are one small item each in one partition:
 * `pk = T#<space>#ChatIndex#all`, `sk = <threadId>`, with `threadId`, `name` (the bot's or the
 * group's, shown with a hit), and what decides who may read the chat:
 * - `botId`: a shared bot chat (the bot's conversation mode is shared);
 * - `memberBotId` + `memberUserId`: one member's private chat with a bot;
 * - `groupId` + `groupBotIds`: a group chat and the bots in it (no bot of its own);
 * - `archived`: the bot or group is archived; the chat is not searchable.
 * One Query reads the whole space's index (at most the search's chat limit + 1 items are read),
 * and the rules of the Postgres `visible()` predicate are applied in the application. Sub-threads
 * are not indexed.
 *
 * Writer: main chats are created outside the DAL today, so nothing writes this index yet;
 * `putChatIndexItem` is the write the thread store's create/rename/archive must call, in the same
 * transaction as the thread item. Until then a DynamoDB deployment's directory is empty.
 */
type ChatIndexEntry = {
  spaceId: string;
  threadId: string;
  name: string;
  botId?: string | null;
  memberBotId?: string | null;
  memberUserId?: string | null;
  groupId?: string | null;
  groupBotIds?: string[];
  archived?: boolean;
};

const indexKey = (spaceId: string) => tenantKey(spaceId, "ChatIndex", "all");

export async function putChatIndexItem(handle: DynamoHandle, entry: ChatIndexEntry) {
  const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
  await handle.doc.send(
    new PutCommand({
      TableName: handle.table,
      Item: {
        pk: indexKey(entry.spaceId),
        sk: entry.threadId,
        entity: "ChatIndex",
        v: 1,
        ...entry,
      },
    }),
  );
}

type Item = Record<string, unknown>;
const text = (value: unknown) => (typeof value === "string" ? value : null);

export function createDynamoChatDirectory(handle: DynamoHandle): ChatDirectory {
  return {
    async chats(request, limit) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const items: Item[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const result = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": indexKey(request.spaceId) },
            ExclusiveStartKey: startKey,
            ConsistentRead: true,
          }),
        );
        items.push(...(result.Items ?? []));
        startKey = result.LastEvaluatedKey;
      } while (startKey && items.length <= limit * 2);
      const open = new Set(request.openGroupIds ?? []);
      const out: SearchableChat[] = [];
      for (const item of items) {
        if (item.archived === true) continue;
        const botId = text(item.botId);
        const memberBotId = text(item.memberBotId);
        const groupId = text(item.groupId);
        const shared = botId !== null && groupId === null;
        const mine = memberBotId !== null && text(item.memberUserId) === (request.userId ?? null);
        const group = botId === null && memberBotId === null && groupId !== null;
        const bots = Array.isArray(item.groupBotIds) ? (item.groupBotIds as string[]) : [];
        const readable =
          request.mode === "space"
            ? shared || mine || (group && open.has(groupId))
            : shared || mine || group;
        if (!readable) continue;
        if (
          request.mode === "bot" &&
          !(
            botId === request.botId ||
            memberBotId === request.botId ||
            bots.includes(request.botId ?? "")
          )
        )
          continue;
        out.push({
          threadId: String(item.sk),
          name: text(item.name) ?? "",
          botId: botId ?? memberBotId,
          groupId,
        });
        if (out.length > limit) break;
      }
      return out;
    },
  };
}
