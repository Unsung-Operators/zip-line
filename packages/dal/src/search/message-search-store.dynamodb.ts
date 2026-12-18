import type { ChatSearchPageRequest, HistoryScope, ThreadSearchRow } from "@rakazo/db";
import { historySearchText, searchTerms } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type {
  ChatDirectory,
  MessageSearchStore,
  SearchableChat,
  SpaceMessageHit,
} from "./message-search-store.js";
import { SearchScopeUnsupportedError } from "./message-search-store.js";

/**
 * No-idle-cost search: no index, no search cluster. A search reads the chat's own messages (the
 * `Msg#<seq>` items of `T#<space>#Thread#<threadId>`, see message-store.dynamodb.ts), newest
 * first, and matches words in the application, so cost is paid per search in read capacity.
 *
 * Limits (documented, enforced):
 * - Scope is one chat. Chat-wide scopes need an index and are not offered on this backend.
 * - At most MAX_EXAMINED (2000) messages are read per call. When that budget runs out before the page
 *   is full the call returns what it found plus `resumeBeforeSeq`; the history search continues
 *   from there for its own bounded number of calls and then reports the result as partial.
 * - Matching: every word of a query (letters and digits, case and width folded, as the
 *   Postgres blind-index path does) must appear in the message's searchable text.
 * - Not enforced here, because the data is in other tables: channel-run and routine-owner
 *   restrictions (throw SearchScopeUnsupportedError instead of widening), the bot filter
 *   (only this bot's own id is accepted), and hiding messages still waiting in a steering queue.
 * - Messages are not encrypted at rest on this backend, so there is no blind index.
 *
 * Chat-wide search (`searchChatsPage` for `my_chats`/`bot`, `searchSpaceMessages`): DynamoDB cannot
 * join threads to bots, so the chats come from a `ChatDirectory` (see chat-directory.dynamodb.ts,
 * an index of the space's chats, one small item per chat). The search then walks those chats'
 * message partitions together: one reverse Query per chat (the chat's own `Msg#<seq>` items),
 * merged newest first by `createdAt` (ties: larger message id first), and filters in the
 * application. Limits, all enforced:
 * - At most MAX_CHATS (200) chats; a longer directory throws SearchScopeUnsupportedError instead
 *   of quietly dropping the oldest chats from the search.
 * - The offset-paged search pages by position in that merged stream, not by match: `offset` skips
 *   that many messages, a call examines at most `offset + MAX_EXAMINED` and says `more` when it
 *   stopped early. Skipping re-reads the skipped messages, so a deep page costs more reads; the
 *   history search already stops at offset 10,000 and reports the result as capped.
 * - Read cost is per search: up to MAX_CHATS first-page reads plus the messages examined; nothing
 *   when idle. A chat is read only as far as the merge needs, in pages of REFILL messages.
 * - Sub-threads, steering-queue hiding and the encryption blind index are not part of this backend;
 *   the directory lists main chats and groups only.
 * - `searchSpaceMessages` matches a case-insensitive substring of the message's JSON text, the
 *   Postgres `ILIKE` over `blocks::text`, skips delivery prompts, and yields hits 25 at a time,
 *   bot chats before groups, stopping after MAX_HITS_PER_SCOPE hits or MAX_EXAMINED messages of a
 *   scope, whichever comes first.
 */
const MAX_EXAMINED = 2000;
const MAX_CHATS = 200;
const MAX_HITS_PER_SCOPE = 500;
const HEAD_PAGE = 10;
const REFILL = 50;
const HITS_PER_PAGE = 25;

const QUERY_PAGE = 200;
const SEQ_WIDTH = 10;
const pad = (seq: number) => `Msg#${String(seq).padStart(SEQ_WIDTH, "0")}`;

type Item = Record<string, unknown>;
type Block = { kind?: unknown; [key: string]: unknown };
const kindsOf = (blocks: unknown): Set<string> =>
  new Set(
    (Array.isArray(blocks) ? (blocks as Block[]) : []).flatMap((b) =>
      b && typeof b.kind === "string" ? [b.kind] : [],
    ),
  );
const hasAny = (kinds: Set<string>, wanted: string[]) => wanted.some((k) => kinds.has(k));

/** The kind filters of the history search, as the Postgres SQL defines them. */
function matchesKind(kind: string, role: string, blocks: unknown): boolean {
  const kinds = kindsOf(blocks);
  switch (kind) {
    case "bot_messages":
      return hasAny(kinds, ["bot_message_sent", "bot_message_received", "handoff"]);
    case "user_messages":
      return role === "user" && hasAny(kinds, ["text", "channel_message", "file", "image"]);
    case "tool_work":
      return role === "bot" && kinds.has("steps");
    default:
      return role === "bot" && hasAny(kinds, ["text", "steps", "products"]);
  }
}

function checkScope(scope: HistoryScope, botId: string | undefined) {
  if (scope.channelId) throw new SearchScopeUnsupportedError("a channel scope");
  if (scope.ownerOnly) throw new SearchScopeUnsupportedError("a routine owner scope");
  if (botId !== undefined && botId !== scope.botId)
    throw new SearchScopeUnsupportedError("a bot filter naming another bot");
}

/** Whether a message passes the kind, date and word filters of a history search page. */
function messageMatches(
  item: Item,
  page: Pick<ChatSearchPageRequest, "kinds" | "before" | "after">,
  wanted: string[][],
  createdAt: Date,
): boolean {
  if (page.before && !(createdAt < page.before)) return false;
  if (page.after && !(createdAt >= page.after)) return false;
  const role = String(item.role);
  if (page.kinds && !page.kinds.some((kind) => matchesKind(kind, role, item.blocks))) return false;
  if (wanted.length) {
    const words = new Set(searchTerms(historySearchText(item.blocks as never)));
    if (!wanted.some((query) => query.length > 0 && query.every((w) => words.has(w)))) return false;
  }
  return true;
}

const rowOf = (item: Item, threadId: string, createdAt: Date, name?: string): ThreadSearchRow => ({
  id: String(item.id),
  seq: Number(item.seq),
  role: String(item.role),
  runId: typeof item.runId === "string" ? item.runId : null,
  replyToMessageId: typeof item.replyToMessageId === "string" ? item.replyToMessageId : null,
  createdAt,
  blocks: item.blocks as never,
  threadId,
  ...(name ? { chatName: name } : {}),
  // Always re-checked by the caller, which also says which query matched.
  indexed: true,
});

/** Newest first by time, then by message id: the order of the Postgres offset search. */
const newer = (a: Item, b: Item) =>
  Number(a.createdAt) !== Number(b.createdAt)
    ? Number(a.createdAt) > Number(b.createdAt)
    : String(a.id) > String(b.id);

/**
 * The messages of several chats as one stream, newest first. Chats are read lazily: a first
 * small page of each, then REFILL more of a chat when the merge has used up what it holds. A
 * chat's `upTo` bounds its sequence (the searching chat stops before the search boundary).
 */
async function* mergedMessages(
  handle: DynamoHandle,
  spaceId: string,
  chats: readonly SearchableChat[],
  upTo: (threadId: string) => number | undefined,
): AsyncGenerator<{ item: Item; chat: SearchableChat }> {
  const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
  type Reader = { chat: SearchableChat; buffer: Item[]; hi: number; done: boolean };
  const fetch = async (reader: Reader, size: number) => {
    if (reader.hi < 0) {
      reader.done = true;
      return;
    }
    const result = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        KeyConditionExpression: "pk = :pk AND sk BETWEEN :lo AND :hi",
        ExpressionAttributeValues: {
          ":pk": tenantKey(spaceId, "Thread", reader.chat.threadId),
          ":lo": pad(0),
          ":hi": pad(reader.hi),
        },
        ScanIndexForward: false,
        Limit: size,
        ConsistentRead: true,
      }),
    );
    const items = result.Items ?? [];
    reader.buffer.push(...items);
    const last = items.at(-1);
    reader.hi = last ? Number(last.seq) - 1 : -1;
    if (items.length < size || reader.hi < 0) reader.done = true;
  };
  const readers: Reader[] = chats.map((chat) => {
    const limit = upTo(chat.threadId);
    return {
      chat,
      buffer: [],
      hi: limit === undefined ? 10 ** SEQ_WIDTH - 1 : limit - 1,
      done: false,
    };
  });
  for (let i = 0; i < readers.length; i += 10)
    await Promise.all(readers.slice(i, i + 10).map((reader) => fetch(reader, HEAD_PAGE)));
  for (;;) {
    let best: Reader | undefined;
    for (const reader of readers) {
      if (!reader.buffer.length) continue;
      if (!best || newer(reader.buffer[0]!, best.buffer[0]!)) best = reader;
    }
    if (!best) return;
    const item = best.buffer.shift()!;
    // A drained chat that may have more is topped up before the next comparison.
    if (!best.buffer.length && !best.done) await fetch(best, REFILL);
    yield { item, chat: best.chat };
  }
}

export function createDynamoMessageSearchStore(
  handle: DynamoHandle,
  options: { maxExamined?: number; chats?: ChatDirectory } = {},
): MessageSearchStore {
  const budget = options.maxExamined ?? MAX_EXAMINED;

  async function chatsFor(
    request: Parameters<ChatDirectory["chats"]>[0],
    feature: string,
  ): Promise<SearchableChat[]> {
    if (!options.chats) throw new SearchScopeUnsupportedError(feature);
    const chats = await options.chats.chats(request, MAX_CHATS);
    if (chats.length > MAX_CHATS)
      throw new SearchScopeUnsupportedError(`more than ${MAX_CHATS} chats`);
    return chats;
  }

  return {
    async searchChatsPage(scope, page) {
      checkScope(scope, page.scope === "this_chat" ? page.botId : undefined);
      if (page.limit <= 0) return { rows: [] };
      let chats: SearchableChat[];
      if (page.scope === "this_chat") {
        chats = [{ threadId: scope.threadId, name: "", botId: scope.botId, groupId: null }];
      } else {
        const bot = page.scope === "bot" ? scope.botId : page.botId;
        chats = await chatsFor(
          {
            spaceId: scope.spaceId,
            mode: bot === undefined ? "my_chats" : "bot",
            botId: bot,
            userId: scope.requesterUserId,
          },
          page.scope === "bot" ? "the bot scope" : "the my_chats scope",
        );
      }
      const wanted = page.queries.map(searchTerms);
      const rows: ThreadSearchRow[] = [];
      const limitBefore = page.beforeSeq;
      const upTo = (threadId: string) => (threadId === scope.threadId ? limitBefore : undefined);
      let popped = 0;
      const cap = page.offset + budget;
      const stream = mergedMessages(handle, scope.spaceId, chats, upTo);
      try {
        for await (const { item, chat } of stream) {
          popped += 1;
          if (popped > page.offset) {
            const createdAt = new Date(Number(item.createdAt));
            const inRun = page.scope !== "this_chat" && scope.searchAt;
            if (
              !(inRun && !(createdAt < scope.searchAt!)) &&
              messageMatches(item, page, wanted, createdAt)
            ) {
              rows.push({
                ...rowOf(item, chat.threadId, createdAt, chat.name),
                groupId: chat.groupId,
                offsetAfter: popped,
              });
              if (rows.length >= page.limit) return { rows, consumed: popped - page.offset };
            }
          }
          if (popped >= cap) return { rows, consumed: popped - page.offset, more: true };
        }
      } finally {
        await stream.return(undefined);
      }
      return { rows, consumed: Math.max(0, popped - page.offset) };
    },

    async *searchSpaceMessages(actor, request) {
      const needle = JSON.stringify(request.query).slice(1, -1).toLowerCase();
      const all = await chatsFor(
        {
          spaceId: actor.spaceId,
          mode: "space",
          userId: actor.userId,
          openGroupIds: request.openGroupIds,
        },
        "the content search",
      );
      for (const scoped of [
        all.filter((chat) => chat.groupId === null),
        all.filter((chat) => chat.groupId !== null),
      ]) {
        if (!scoped.length) continue;
        let hits: SpaceMessageHit[] = [];
        let found = 0;
        let examined = 0;
        const stream = mergedMessages(handle, actor.spaceId, scoped, () => undefined);
        try {
          for await (const { item, chat } of stream) {
            request.signal?.throwIfAborted();
            examined += 1;
            const kinds = kindsOf(item.blocks);
            if (
              !kinds.has("delivery") &&
              JSON.stringify(item.blocks).toLowerCase().includes(needle)
            ) {
              hits.push({
                id: String(item.id),
                threadId: chat.threadId,
                seq: Number(item.seq),
                blocks: item.blocks as SpaceMessageHit["blocks"],
                ...(chat.groupId
                  ? { groupId: chat.groupId, groupName: chat.name }
                  : { botId: chat.botId ?? undefined, botName: chat.name }),
              });
              found += 1;
              if (hits.length >= HITS_PER_PAGE) {
                yield hits;
                hits = [];
              }
            }
            if (found >= MAX_HITS_PER_SCOPE || examined >= budget) break;
          }
        } finally {
          await stream.return(undefined);
        }
        if (hits.length) yield hits;
      }
    },

    async searchThreadPage(scope, page) {
      checkScope(scope, page.botId);
      if (page.limit <= 0) return { rows: [] };
      if (page.beforeSeq !== undefined && page.beforeSeq <= 0) return { rows: [] };
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const wanted = page.queries.map(searchTerms);
      const rows: ThreadSearchRow[] = [];
      let examined = 0;
      let lastSeq: number | undefined;
      let startKey: Record<string, unknown> | undefined;
      do {
        const result = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND sk BETWEEN :lo AND :hi",
            ExpressionAttributeValues: {
              ":pk": tenantKey(scope.spaceId, "Thread", scope.threadId),
              ":lo": pad(0),
              ":hi": pad(page.beforeSeq === undefined ? 10 ** SEQ_WIDTH - 1 : page.beforeSeq - 1),
            },
            ScanIndexForward: false,
            Limit: Math.min(QUERY_PAGE, budget - examined),
            ExclusiveStartKey: startKey,
            ConsistentRead: true,
          }),
        );
        for (const item of result.Items ?? []) {
          examined += 1;
          lastSeq = Number(item.seq);
          const createdAt = new Date(Number(item.createdAt));
          if (scope.searchBeforeSeq !== undefined && lastSeq >= scope.searchBeforeSeq) continue;
          if (!messageMatches(item, page, wanted, createdAt)) continue;
          rows.push({ ...rowOf(item, scope.threadId, createdAt) });
          if (rows.length >= page.limit) return { rows };
        }
        startKey = result.LastEvaluatedKey;
      } while (startKey && examined < budget);
      // Out of budget with messages left: say where to continue rather than claim the end.
      return startKey && lastSeq !== undefined ? { rows, resumeBeforeSeq: lastSeq } : { rows };
    },
  };
}
