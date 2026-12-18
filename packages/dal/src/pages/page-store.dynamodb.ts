import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type {
  PageListItem,
  PageRecord,
  PageScope,
  PageStore,
  PageVersionRecord,
} from "./page-store.js";

/**
 * Key design. A page and its versions share one partition, so one Query reads them together:
 * - page item: `pk = T#<space>#Page#<id>`, `sk = #`, `entity = Page`, the record's fields as
 *   attributes (dates in epoch ms, absent optional fields omitted) and `v` (bumped on every save);
 * - version item: same `pk`, `sk = V#<version, 10 digits>`, `entity = PageVersion`, with the
 *   version's fields (`images` as the JSON it was given, `abilities` as a list).
 * The space is part of the key, so an id from another space addresses a different, empty
 * partition. Access patterns:
 * - get / getVersion: GetItem, strongly consistent; listVersions: one Query, newest first;
 * - create: one TransactWriteItems of the page item, version 1 and the index items below;
 * - saveVersion: one TransactWriteItems that updates the page item under the condition
 *   `currentVersion = :expected AND updatedAt = :seen` (the optimistic-concurrency check; a stale
 *   save cancels the whole transaction), puts the new version item and moves the index items;
 * - remove: version items first (in transactions of up to 100), then the page and index items.
 * Reachable list: the chat of a bot reaches the pages of its bot and of its group, so each page
 * has up to two index items, `pk = T#<space>#PageByBot#<botId>` and `T#<space>#PageByGroup#<groupId>`,
 * `sk = <updatedAt, 15 digits>#<pageId>`, with `userId`, `memberUserId` and `pageId` (never a copy
 * of the title or visibility). One Query per partition, newest first, strongly consistent; the
 * owner and private-chat rules are applied in the application, then the pages are read in
 * batches for their current title and visibility, so those can change without touching the index.
 * Only a write that changes `updatedAt` moves an index item, and `saveVersion` is the only one
 * in this part; it must stay the only writer of `updatedAt` once other page writes move here.
 * Limits: an item is at most 400 KB, so a version's source, compiled code and images together
 * must fit; larger content needs the object store (not in this part). Not in this part:
 * sharing, pinning, titles and icons, comments, apps and images tables.
 */
const VERSION_PAD = 10;
const TIME_PAD = 15;
const BATCH_GET_LIMIT = 100;
const INDEX_PAGE = 100;
const TRANSACTION_LIMIT = 100;

type Item = Record<string, unknown>;

const pageKey = (spaceId: string, id: string) => ({
  pk: tenantKey(spaceId, "Page", id),
  sk: SELF_SORT_KEY,
});

const versionSort = (version: number) => `V#${String(version).padStart(VERSION_PAD, "0")}`;

const versionKey = (spaceId: string, pageId: string, version: number) => ({
  pk: tenantKey(spaceId, "Page", pageId),
  sk: versionSort(version),
});

const indexSort = (updatedAt: number, id: string) =>
  `${String(updatedAt).padStart(TIME_PAD, "0")}#${id}`;

/** The index items of a page: one per bot and one per group it belongs to. */
function indexKeys(page: PageRecord): { pk: string; sk: string }[] {
  const sk = indexSort(page.updatedAt.getTime(), page.id);
  return [
    ...(page.botId ? [{ pk: tenantKey(page.spaceId, "PageByBot", page.botId), sk }] : []),
    ...(page.groupId ? [{ pk: tenantKey(page.spaceId, "PageByGroup", page.groupId), sk }] : []),
  ];
}

const indexItems = (page: PageRecord): Item[] =>
  indexKeys(page).map((key) => ({
    ...key,
    entity: "PageIndex",
    pageId: page.id,
    userId: page.userId,
    ...(page.memberUserId ? { memberUserId: page.memberUserId } : {}),
  }));

const orNull = (value: unknown): string | null =>
  value === undefined || value === null ? null : String(value);

function toPage(item: Item): PageRecord {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    userId: String(item.userId),
    botId: orNull(item.botId),
    groupId: orNull(item.groupId),
    memberUserId: orNull(item.memberUserId),
    title: String(item.title),
    icon: orNull(item.icon),
    iconColor: orNull(item.iconColor),
    visibility: String(item.visibility),
    pinnedAt: item.pinnedAt === undefined ? null : new Date(Number(item.pinnedAt)),
    currentVersion: Number(item.currentVersion),
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

function toVersion(item: Item): PageVersionRecord {
  return {
    id: String(item.id),
    pageId: String(item.pageId),
    version: Number(item.version),
    title: String(item.title),
    source: String(item.source),
    code: String(item.code),
    images: item.images ?? null,
    abilities: ((item.abilities as string[] | undefined) ?? []).map(String),
    createdAt: new Date(Number(item.createdAt)),
  };
}

function versionItem(
  spaceId: string,
  pageId: string,
  version: number,
  content: {
    title: string;
    source: string;
    code: string;
    images?: unknown;
    abilities?: readonly string[];
  },
  at: number,
): Item {
  return {
    ...versionKey(spaceId, pageId, version),
    entity: "PageVersion",
    v: 0,
    id: randomUUID().replaceAll("-", ""),
    pageId,
    version,
    title: content.title,
    source: content.source,
    code: content.code,
    ...(content.images === undefined || content.images === null ? {} : { images: content.images }),
    abilities: [...(content.abilities ?? [])],
    createdAt: at,
  };
}

const put = (table: string, Item: Item) => ({
  Put: { TableName: table, Item, ConditionExpression: "attribute_not_exists(pk)" },
});

const isCancelled = (error: unknown) =>
  (error as { name?: string }).name === "TransactionCanceledException";

export function createDynamoPageStore(handle: DynamoHandle): PageStore {
  async function getItem(Key: { pk: string; sk: string }): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key, ConsistentRead: true }),
    );
    return result.Item;
  }

  async function transact(items: unknown[]) {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    await handle.doc.send(new TransactWriteCommand({ TransactItems: items as never[] }));
  }

  async function pagesById(
    spaceId: string,
    ids: readonly string[],
  ): Promise<Map<string, PageRecord>> {
    const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
    const found = new Map<string, PageRecord>();
    for (let from = 0; from < ids.length; from += BATCH_GET_LIMIT) {
      let pending: Record<string, unknown>[] = ids
        .slice(from, from + BATCH_GET_LIMIT)
        .map((id) => pageKey(spaceId, id));
      while (pending.length > 0) {
        const result = await handle.doc.send(
          new BatchGetCommand({
            RequestItems: { [handle.table]: { Keys: pending, ConsistentRead: true } },
          }),
        );
        for (const item of result.Responses?.[handle.table] ?? []) {
          const page = toPage(item);
          found.set(page.id, page);
        }
        pending = (result.UnprocessedKeys?.[handle.table]?.Keys ?? []) as Record<string, unknown>[];
      }
    }
    return found;
  }

  /** The first `limit` pages of one index partition that the scope reaches, newest first. */
  async function reachableIn(
    partition: string,
    scope: PageScope,
    options: { titleContains?: string; after?: { updatedAt: Date; id: string }; limit: number },
  ): Promise<PageRecord[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const needle = options.titleContains?.toLowerCase();
    const matched: PageRecord[] = [];
    let from: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: options.after ? "pk = :pk AND sk < :after" : "pk = :pk",
          ExpressionAttributeValues: {
            ":pk": partition,
            ...(options.after
              ? { ":after": indexSort(options.after.updatedAt.getTime(), options.after.id) }
              : {}),
          },
          ScanIndexForward: false,
          ConsistentRead: true,
          Limit: INDEX_PAGE,
          ExclusiveStartKey: from,
        }),
      );
      const ids = (result.Items ?? [])
        .filter(
          (item) =>
            item.userId === scope.userId &&
            (item.memberUserId === undefined || item.memberUserId === scope.memberUserId),
        )
        .map((item) => String(item.pageId));
      const pages = await pagesById(scope.spaceId, ids);
      for (const id of ids) {
        const page = pages.get(id);
        if (!page) continue;
        if (needle && !page.title.toLowerCase().includes(needle)) continue;
        matched.push(page);
        if (matched.length === options.limit) return matched;
      }
      from = result.LastEvaluatedKey;
    } while (from);
    return matched;
  }

  return {
    async get(spaceId, id) {
      const item = await getItem(pageKey(spaceId, id));
      return item ? toPage(item) : undefined;
    },
    async getVersion(spaceId, pageId, version) {
      const item = await getItem(versionKey(spaceId, pageId, version));
      return item ? toVersion(item) : undefined;
    },
    async listVersions(spaceId, pageId) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const found: PageVersionRecord[] = [];
      let from: Record<string, unknown> | undefined;
      do {
        const result = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :v)",
            ExpressionAttributeValues: { ":pk": tenantKey(spaceId, "Page", pageId), ":v": "V#" },
            ScanIndexForward: false,
            ConsistentRead: true,
            ExclusiveStartKey: from,
          }),
        );
        for (const item of result.Items ?? []) found.push(toVersion(item));
        from = result.LastEvaluatedKey;
      } while (from);
      return found;
    },
    async listReachable(scope, options) {
      const partitions = [
        tenantKey(scope.spaceId, "PageByBot", scope.botId),
        ...(scope.groupId ? [tenantKey(scope.spaceId, "PageByGroup", scope.groupId)] : []),
      ];
      const lists = await Promise.all(partitions.map((pk) => reachableIn(pk, scope, options)));
      const byId = new Map<string, PageRecord>();
      for (const page of lists.flat()) byId.set(page.id, page);
      return [...byId.values()]
        .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.id < b.id ? 1 : -1))
        .slice(0, options.limit)
        .map(
          ({ id, title, visibility, updatedAt }): PageListItem => ({
            id,
            title,
            visibility,
            updatedAt,
          }),
        );
    },
    async create(input) {
      const id = randomUUID().replaceAll("-", "");
      const now = Date.now();
      const optional: Item = {};
      for (const field of ["botId", "groupId", "memberUserId", "icon", "iconColor"] as const) {
        const value = input[field];
        if (value !== undefined && value !== null) optional[field] = value;
      }
      const item: Item = {
        ...pageKey(input.spaceId, id),
        entity: "Page",
        v: 0,
        id,
        spaceId: input.spaceId,
        userId: input.userId,
        title: input.title,
        visibility: input.visibility ?? "private",
        currentVersion: 1,
        createdAt: now,
        updatedAt: now,
        ...optional,
      };
      const page = toPage(item);
      const first = versionItem(input.spaceId, id, 1, input, now);
      await transact([item, first, ...indexItems(page)].map((row) => put(handle.table, row)));
      return { page, version: toVersion(first) };
    },
    async saveVersion(input) {
      const existing = await getItem(pageKey(input.spaceId, input.pageId));
      if (!existing) return undefined;
      const before = toPage(existing);
      if (before.currentVersion !== input.expectedVersion) return undefined;
      const now = Math.max(Date.now(), before.updatedAt.getTime() + 1);
      const version = input.expectedVersion + 1;
      const title = input.title ?? before.title;
      const after: PageRecord = {
        ...before,
        title,
        currentVersion: version,
        updatedAt: new Date(now),
      };
      const next = versionItem(input.spaceId, input.pageId, version, { ...input, title }, now);
      try {
        await transact([
          {
            Update: {
              TableName: handle.table,
              Key: pageKey(input.spaceId, input.pageId),
              UpdateExpression:
                "SET currentVersion = :next, updatedAt = :now, title = :title, v = v + :one",
              ConditionExpression: "currentVersion = :expected AND updatedAt = :seen",
              ExpressionAttributeValues: {
                ":next": version,
                ":now": now,
                ":title": title,
                ":one": 1,
                ":expected": input.expectedVersion,
                ":seen": before.updatedAt.getTime(),
              },
            },
          },
          put(handle.table, next),
          ...indexKeys(before).map((Key) => ({ Delete: { TableName: handle.table, Key } })),
          ...indexItems(after).map((row) => ({ Put: { TableName: handle.table, Item: row } })),
        ]);
      } catch (error) {
        if (isCancelled(error)) return undefined;
        throw error;
      }
      return { page: after, version: toVersion(next) };
    },
    async remove(spaceId, id) {
      const existing = await getItem(pageKey(spaceId, id));
      if (!existing) return false;
      const page = toPage(existing);
      const versions = await this.listVersions(spaceId, id);
      for (let from = 0; from < versions.length; from += TRANSACTION_LIMIT) {
        await transact(
          versions.slice(from, from + TRANSACTION_LIMIT).map((version) => ({
            Delete: { TableName: handle.table, Key: versionKey(spaceId, id, version.version) },
          })),
        );
      }
      try {
        await transact(
          [pageKey(spaceId, id), ...indexKeys(page)].map((Key, position) => ({
            Delete: {
              TableName: handle.table,
              Key,
              ...(position === 0 ? { ConditionExpression: "attribute_exists(pk)" } : {}),
            },
          })),
        );
      } catch (error) {
        // A concurrent remove won: the page is already gone.
        if (isCancelled(error)) return false;
        throw error;
      }
      return true;
    },
  };
}
