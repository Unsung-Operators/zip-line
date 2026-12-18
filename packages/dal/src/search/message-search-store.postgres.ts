import { escapeJsonSearchWildcards } from "@rakazo/core";
import type { Db } from "@rakazo/db";
import {
  contentEncryptionOf,
  INDEXED_MESSAGE,
  Prisma,
  searchChatsPage,
  searchThreadPage,
  UNINDEXED_MESSAGE,
} from "@rakazo/db";
import type {
  MessageSearchStore,
  SpaceMessageHit,
  SpaceMessageSearchRequest,
  SpaceSearchActor,
} from "./message-search-store.js";

/** Candidates per page when messages are plain text. */
const SEARCH_LIMIT = 25;
/** Recent encrypted messages scanned when no query term is long enough to be indexed. */
const UNINDEXED_SCAN_LIMIT = 200;

/**
 * A delivery is the bot's prompt, hidden in chat, so it is never a result. Filtered before
 * paging so deliveries can't fill the candidate pages; `kind` stays plaintext when encrypted.
 */
const NOT_DELIVERY = Prisma.sql`NOT (m.blocks @> ${JSON.stringify([{ kind: "delivery" }])}::jsonb)`;

interface MessageMatch {
  sql: Prisma.Sql;
  pairs?: Prisma.Sql;
  limit: number;
  pages: number;
}

async function messageMatch(prisma: Db, spaceId: string, query: string): Promise<MessageMatch> {
  const plaintext = Prisma.sql`m.blocks::text ILIKE ${`%${escapeJsonSearchWildcards(query)}%`}`;
  const encryption = contentEncryptionOf(prisma);
  if (!encryption) return { sql: plaintext, limit: SEARCH_LIMIT, pages: 1 };
  const [prefixTokens, pairTokens] = await Promise.all([
    encryption.messageSearchTokens(spaceId, query, "prefix"),
    encryption.messageSearchTokens(spaceId, query, "han-pair"),
  ]);
  // No keys: nothing in the space was ever encrypted (encryption off from the start).
  if (!prefixTokens.length) return { sql: plaintext, limit: SEARCH_LIMIT, pages: 1 };
  const indexed = (sets: number[][]) =>
    sets
      .filter((tokens) => tokens.length)
      .map((tokens) => Prisma.sql`m."searchTokens" @> ${tokens}::int[]`);
  const prefixes = indexed(prefixTokens);
  const pairs = indexed(pairTokens);
  if (!prefixes.length && !pairs.length)
    return {
      sql: Prisma.sql`(${INDEXED_MESSAGE} OR ${plaintext})`,
      limit: UNINDEXED_SCAN_LIMIT,
      pages: 1,
    };
  return {
    sql: Prisma.sql`(${Prisma.join([...prefixes, Prisma.sql`(${UNINDEXED_MESSAGE} AND ${plaintext})`], " OR ")})`,
    pairs: pairs.length ? Prisma.sql`(${Prisma.join(pairs, " OR ")})` : undefined,
    limit: SEARCH_LIMIT * 4,
    // Candidates can share the query's tokens without containing the phrase.
    pages: 5,
  };
}

interface MessageScope {
  destination: Prisma.Sql;
  from: Prisma.Sql;
}

async function* messagePages(
  prisma: Db,
  match: MessageMatch,
  scope: MessageScope,
  signal?: AbortSignal,
): AsyncGenerator<SpaceMessageHit[]> {
  const select = Prisma.sql`SELECT m.id, m."threadId", m.seq, m.blocks, ${scope.destination}`;
  const order = Prisma.sql`ORDER BY m."createdAt" DESC, m.id DESC`;
  const encryption = contentEncryptionOf(prisma);
  const open = async (rows: SpaceMessageHit[]) =>
    (await encryption?.openRows("Message", rows)) ?? rows;
  if (!match.pairs) {
    for (let page = 0; page < match.pages; page++) {
      signal?.throwIfAborted();
      const rows = await prisma.$queryRaw<SpaceMessageHit[]>(Prisma.sql`
        ${select} ${scope.from} AND ${match.sql} ${order}
        LIMIT ${match.limit} OFFSET ${page * match.limit}`);
      signal?.throwIfAborted();
      yield await open(rows);
      if (rows.length < match.limit) break;
    }
    return;
  }

  // Limit both predicates independently, then deduplicate the selected IDs.
  // A match can be outside the prefix window and inside the pair window.
  signal?.throwIfAborted();
  const budget = match.limit * match.pages;
  const window = (predicate: Prisma.Sql) => Prisma.sql`
    (SELECT m.id, m."createdAt" ${scope.from} AND ${predicate} ${order} LIMIT ${budget})`;
  const candidates = await prisma.$queryRaw<Array<{ id: string }>>(Prisma.sql`
    SELECT id FROM (${window(match.sql)} UNION ${window(match.pairs)}) candidates
    ORDER BY "createdAt" DESC, id DESC`);
  for (let offset = 0; offset < candidates.length; offset += match.limit) {
    signal?.throwIfAborted();
    const ids = candidates.slice(offset, offset + match.limit).map(({ id }) => id);
    const rows = await prisma.$queryRaw<SpaceMessageHit[]>(Prisma.sql`
      ${select} ${scope.from} AND m.id = ANY(${ids}::text[])
      ORDER BY array_position(${ids}::text[], m.id)`);
    signal?.throwIfAborted();
    yield await open(rows);
  }
}

/** The chats each member sees, then the open groups: bot chats first, as the app lists them. */
function spaceScopes(actor: SpaceSearchActor, openGroupIds: readonly string[]): MessageScope[] {
  return [
    {
      destination: Prisma.sql`b.id AS "botId", b.name AS "botName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN bots b ON b.id = COALESCE(t."botId", t."memberBotId") AND b."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId} AND b."archivedAt" IS NULL AND ${NOT_DELIVERY}
          -- The chat each member sees: a private bot's is their own, never the shared one.
          AND ((t."botId" IS NOT NULL AND b."conversationMode" = 'shared')
            OR (t."memberUserId" = ${actor.userId} AND b."conversationMode" = 'private'))`,
    },
    {
      destination: Prisma.sql`g.id AS "groupId", g.name AS "groupName"`,
      from: Prisma.sql`
        FROM messages m
        INNER JOIN threads t ON t.id = m."threadId"
        INNER JOIN chat_groups g ON g.id = t."groupId" AND g."spaceId" = t."spaceId"
        WHERE t."spaceId" = ${actor.spaceId}
          AND g.id IN (${Prisma.join(openGroupIds.length ? [...openGroupIds] : [null])})
          AND ${NOT_DELIVERY}`,
    },
  ];
}

/** Today's behaviour behind the interface: visibility, full-text or blind-index candidates in SQL. */
export function createPostgresMessageSearchStore(prisma: Db): MessageSearchStore {
  return {
    async searchChatsPage(scope, page) {
      return { rows: await searchChatsPage(prisma, scope, page) };
    },
    async *searchSpaceMessages(actor: SpaceSearchActor, request: SpaceMessageSearchRequest) {
      const match = await messageMatch(prisma, actor.spaceId, request.query);
      for (const scope of spaceScopes(actor, request.openGroupIds)) {
        yield* messagePages(prisma, match, scope, request.signal);
      }
    },
    async searchThreadPage(scope, page) {
      return { rows: await searchThreadPage(prisma, scope, page) };
    },
  };
}
