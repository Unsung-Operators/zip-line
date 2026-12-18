import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type { ChatDirectory, SearchableChat } from "./message-search-store.js";
import { SearchScopeUnsupportedError } from "./message-search-store.js";

/**
 * Key design. The chats of a space a search may read are one small item each in one partition:
 * `pk = T#<space>#ChatIndex#all`, `sk = <threadId>`, with `threadId`, `name` (the bot's or the
 * group's, shown with a hit), and what decides who may read the chat:
 * - `botId`: a shared bot chat (the bot's conversation mode is shared);
 * - `memberBotId` + `memberUserId`: one member's private chat with a bot;
 * - `groupId` + `groupBotIds`: a group chat and the bots in it (no bot of its own);
 * - `archived`: the bot or group is archived; the chat is not searchable.
 * - an open sub-thread: `parentThreadId` only. It is readable exactly when its parent chat is (a
 *   shared bot chat or the member's own private chat; never a group chat, as in the Postgres
 *   predicate) and shows the parent's name and bot. Closed sub-threads have no index item.
 * The Query reads the whole space's index (at most `MAX_INDEXED` items; more throws
 * `SearchScopeUnsupportedError`), and the rules of the Postgres `visible()` predicate are applied
 * in the application.
 *
 * Writers: the sub-thread store puts the sub-thread's item in the same transaction as the thread
 * item and deletes/re-puts it on close/reopen (`subThreadIndexItem`). The `MainChatStore` puts a
 * main chat's item (`chatIndexItem`) in the transaction that creates the chat and keeps its name,
 * archived flag and group members current (`syncChatIndex`).
 */
const MAX_INDEXED = 2000;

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
  parentThreadId?: string;
};

const indexKey = (spaceId: string) => tenantKey(spaceId, "ChatIndex", "all");

/** The index item of an open sub-thread, written with the thread item and removed when it closes. */
export function subThreadIndexItem(spaceId: string, threadId: string, parentThreadId: string) {
  return {
    pk: indexKey(spaceId),
    sk: threadId,
    entity: "ChatIndex",
    v: 1,
    spaceId,
    threadId,
    name: "",
    parentThreadId,
  };
}

export const subThreadIndexKey = (spaceId: string, threadId: string) => ({
  pk: indexKey(spaceId),
  sk: threadId,
});

/** The index item of a main chat (see the key design above). */
export function chatIndexItem(entry: ChatIndexEntry) {
  return {
    pk: indexKey(entry.spaceId),
    sk: entry.threadId,
    entity: "ChatIndex",
    v: 1,
    ...entry,
  };
}

export const chatIndexKey = subThreadIndexKey;

export async function putChatIndexItem(handle: DynamoHandle, entry: ChatIndexEntry) {
  const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
  await handle.doc.send(new PutCommand({ TableName: handle.table, Item: chatIndexItem(entry) }));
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
        if (items.length > MAX_INDEXED) {
          throw new SearchScopeUnsupportedError(`more than ${MAX_INDEXED} indexed chats`);
        }
      } while (startKey);
      const open = new Set(request.openGroupIds ?? []);
      const mains = new Map<string, Item>();
      for (const item of items) if (!text(item.parentThreadId)) mains.set(String(item.sk), item);
      const out: SearchableChat[] = [];
      for (const item of items) {
        const parentId = text(item.parentThreadId);
        const main = parentId ? mains.get(parentId) : item;
        if (!main || main.archived === true) continue;
        const botId = text(main.botId);
        const memberBotId = text(main.memberBotId);
        const groupId = text(main.groupId);
        const shared = botId !== null && groupId === null;
        const mine = memberBotId !== null && text(main.memberUserId) === (request.userId ?? null);
        const group = botId === null && memberBotId === null && groupId !== null;
        const bots = Array.isArray(main.groupBotIds) ? (main.groupBotIds as string[]) : [];
        const readable = parentId
          ? shared || mine
          : request.mode === "space"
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
          name: text(main.name) ?? "",
          botId: botId ?? memberBotId,
          groupId,
        });
        if (out.length > limit) break;
      }
      return out;
    },
  };
}
