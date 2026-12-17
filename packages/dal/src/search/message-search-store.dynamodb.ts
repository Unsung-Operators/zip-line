import { historySearchText, searchTerms } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type { MessageSearchStore } from "./message-search-store.js";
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
 */
const MAX_EXAMINED = 2000;

const QUERY_PAGE = 200;
const SEQ_WIDTH = 10;
const pad = (seq: number) => `Msg#${String(seq).padStart(SEQ_WIDTH, "0")}`;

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

export function createDynamoMessageSearchStore(
  handle: DynamoHandle,
  options: { maxExamined?: number } = {},
): MessageSearchStore {
  const budget = options.maxExamined ?? MAX_EXAMINED;
  return {
    async searchThreadPage(scope, page) {
      if (scope.channelId) throw new SearchScopeUnsupportedError("a channel scope");
      if (scope.ownerOnly) throw new SearchScopeUnsupportedError("a routine owner scope");
      if (page.botId !== undefined && page.botId !== scope.botId)
        throw new SearchScopeUnsupportedError("a bot filter naming another bot");
      if (page.limit <= 0) return { rows: [] };
      if (page.beforeSeq !== undefined && page.beforeSeq <= 0) return { rows: [] };
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const wanted = page.queries.map(searchTerms);
      const rows: import("@rakazo/db").ThreadSearchRow[] = [];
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
          if (page.before && !(createdAt < page.before)) continue;
          if (page.after && !(createdAt >= page.after)) continue;
          const role = String(item.role);
          if (page.kinds && !page.kinds.some((kind) => matchesKind(kind, role, item.blocks)))
            continue;
          if (wanted.length) {
            const words = new Set(searchTerms(historySearchText(item.blocks as never)));
            if (!wanted.some((query) => query.length > 0 && query.every((w) => words.has(w))))
              continue;
          }
          rows.push({
            id: String(item.id),
            seq: lastSeq,
            role,
            runId: typeof item.runId === "string" ? item.runId : null,
            replyToMessageId:
              typeof item.replyToMessageId === "string" ? item.replyToMessageId : null,
            createdAt,
            blocks: item.blocks as never,
            threadId: scope.threadId,
            // Always re-checked by the caller, which also says which query matched.
            indexed: true,
          });
          if (rows.length >= page.limit) return { rows };
        }
        startKey = result.LastEvaluatedKey;
      } while (startKey && examined < budget);
      // Out of budget with messages left: say where to continue rather than claim the end.
      return startKey && lastSeq !== undefined ? { rows, resumeBeforeSeq: lastSeq } : { rows };
    },
  };
}
