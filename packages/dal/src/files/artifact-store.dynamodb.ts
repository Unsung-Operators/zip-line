import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { ArtifactRecord, ArtifactStore, ArtifactViewFilter } from "./artifact-store.js";

/**
 * Key design. One item per artifact: `pk = T#<space>#Artifact#<id>`, `sk = #` (the self sort key),
 * `entity = Artifact`, with the record's fields as attributes (`createdAt` in epoch ms, absent
 * optional fields omitted) and `v`. The space is part of the key, so an id from another space
 * addresses a different, empty item. Only metadata is stored: the file bytes stay in the object
 * store under `storageKey`, and nothing here is encrypted by this layer. Access patterns:
 * - get by id: GetItem (strongly consistent);
 * - get several ids (image blocks of a turn): BatchGetItem in chunks of 100;
 * - create: one TransactWriteItems of the artifact item and its family item (below), each guarded
 *   by `attribute_not_exists(pk)`;
 * - remove: one TransactWriteItems deleting both items, guarded by `attribute_exists(pk)`.
 * Two more items serve the lists:
 * - family item, one per artifact: `pk = T#<space>#ArtifactFamily#<rootId>` (`rootId` is
 *   `rootArtifactId`, or the artifact's own id for a family's first version), `sk = V#<version,
 *   10 digits>#<id>`, `entity = ArtifactVersion`, a full copy of the record. One Query, newest
 *   first, lists a family; the copy is written and deleted with the artifact, never updated alone.
 * - bot list: the artifact item carries `gsi1pk = T#<space>#ArtifactBot#<botId>` and `gsi1sk =
 *   <createdAt, 15 digits>#<id>` only when it has a bot and no group, so the sparse index holds
 *   exactly one bot's own files. The index is eventually consistent: a file made a moment ago may
 *   not be listed yet, although `get` finds it.
 * Who sees a file (`memberUserId` null or the viewer) and the hidden types are filtered in the
 * application after the Query, so a family or bot with many private files still reads them all.
 * Not in this part: the client-nonce dedupe and the search of artifact names.
 * Removing a family's first version does not remove its later versions (Postgres cascades; here
 * the caller removes versions one at a time, as the delete-family flow already does).
 */
const BATCH_GET_LIMIT = 100;
const PAD = 15;
const VERSION_PAD = 10;

type Item = Record<string, unknown>;

const key = (spaceId: string, id: string) => ({
  pk: tenantKey(spaceId, "Artifact", id),
  sk: SELF_SORT_KEY,
});

const familyKey = (spaceId: string, rootId: string, version: number, id: string) => ({
  pk: tenantKey(spaceId, "ArtifactFamily", rootId),
  sk: `V#${String(version).padStart(VERSION_PAD, "0")}#${id}`,
});

const botIndexKey = (spaceId: string, botId: string) => tenantKey(spaceId, "ArtifactBot", botId);

const seenBy = (record: ArtifactRecord, filter: ArtifactViewFilter) =>
  record.memberUserId === null || record.memberUserId === filter.viewerUserId;

const orNull = (value: unknown): string | null =>
  value === undefined || value === null ? null : String(value);

function toRecord(item: Item): ArtifactRecord {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    botId: orNull(item.botId),
    groupId: orNull(item.groupId),
    userId: String(item.userId),
    runId: orNull(item.runId),
    memberUserId: orNull(item.memberUserId),
    name: String(item.name),
    description: orNull(item.description),
    mimeType: String(item.mimeType),
    size: Number(item.size),
    hash: String(item.hash),
    storageKey: String(item.storageKey),
    rootArtifactId: orNull(item.rootArtifactId),
    version: Number(item.version),
    createdAt: new Date(Number(item.createdAt)),
  };
}

export function createDynamoArtifactStore(handle: DynamoHandle): ArtifactStore {
  return {
    async get(spaceId, id) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: key(spaceId, id), ConsistentRead: true }),
      );
      return result.Item ? toRecord(result.Item) : undefined;
    },
    async getMany(spaceId, ids) {
      const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
      const unique = [...new Set(ids)];
      const found: ArtifactRecord[] = [];
      for (let from = 0; from < unique.length; from += BATCH_GET_LIMIT) {
        let pending: Record<string, unknown>[] = unique
          .slice(from, from + BATCH_GET_LIMIT)
          .map((id) => key(spaceId, id));
        while (pending.length > 0) {
          const result = await handle.doc.send(
            new BatchGetCommand({
              RequestItems: { [handle.table]: { Keys: pending, ConsistentRead: true } },
            }),
          );
          for (const item of result.Responses?.[handle.table] ?? []) found.push(toRecord(item));
          pending = (result.UnprocessedKeys?.[handle.table]?.Keys ?? []) as Record<
            string,
            unknown
          >[];
        }
      }
      return found;
    },
    async create(input) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const id = randomUUID().replaceAll("-", "");
      const optional: Item = {};
      for (const field of [
        "botId",
        "groupId",
        "runId",
        "memberUserId",
        "description",
        "rootArtifactId",
      ] as const) {
        const value = input[field];
        if (value !== undefined && value !== null) optional[field] = value;
      }
      const item: Item = {
        ...key(input.spaceId, id),
        entity: "Artifact",
        v: 0,
        id,
        spaceId: input.spaceId,
        userId: input.userId,
        name: input.name,
        mimeType: input.mimeType,
        size: input.size,
        hash: input.hash,
        storageKey: input.storageKey,
        version: input.version ?? 1,
        createdAt: Date.now(),
        ...optional,
      };
      const record = toRecord(item);
      const rootId = record.rootArtifactId ?? id;
      const mainItem: Item =
        record.botId && !record.groupId
          ? {
              ...item,
              gsi1pk: botIndexKey(input.spaceId, record.botId),
              gsi1sk: `${String(record.createdAt.getTime()).padStart(PAD, "0")}#${id}`,
            }
          : item;
      const familyItem: Item = {
        ...item,
        ...familyKey(input.spaceId, rootId, record.version, id),
        entity: "ArtifactVersion",
      };
      await handle.doc.send(
        new TransactWriteCommand({
          TransactItems: [mainItem, familyItem].map((row) => ({
            Put: {
              TableName: handle.table,
              Item: row,
              ConditionExpression: "attribute_not_exists(pk)",
            },
          })) as never[],
        }),
      );
      return toRecord(item);
    },
    async remove(spaceId, id) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const existing = await this.get(spaceId, id);
      if (!existing) return undefined;
      const rootId = existing.rootArtifactId ?? existing.id;
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [key(spaceId, id), familyKey(spaceId, rootId, existing.version, id)].map(
              (Key) => ({
                Delete: {
                  TableName: handle.table,
                  Key,
                  ConditionExpression: "attribute_exists(pk)",
                },
              }),
            ) as never[],
          }),
        );
      } catch (error) {
        // A concurrent remove won: the item is already gone.
        if ((error as { name?: string }).name === "TransactionCanceledException") return undefined;
        throw error;
      }
      return existing;
    },
    async listForBot(spaceId, botId, filter) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const found: ArtifactRecord[] = [];
      let from: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :pk",
            ExpressionAttributeValues: { ":pk": botIndexKey(spaceId, botId) },
            ScanIndexForward: false,
            ExclusiveStartKey: from,
          }),
        );
        for (const item of page.Items ?? []) {
          const record = toRecord(item);
          if (!seenBy(record, filter) || filter.excludeMimeTypes.includes(record.mimeType))
            continue;
          found.push(record);
        }
        from = page.LastEvaluatedKey;
      } while (from);
      return found;
    },
    async listFamily(spaceId, familyId, filter) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const anchor = await this.get(spaceId, familyId);
      if (!anchor || !seenBy(anchor, filter) || filter.excludeMimeTypes.includes(anchor.mimeType))
        return undefined;
      const rootId = anchor.rootArtifactId ?? anchor.id;
      const found: ArtifactRecord[] = [];
      let from: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": tenantKey(spaceId, "ArtifactFamily", rootId) },
            ScanIndexForward: false,
            ConsistentRead: true,
            ExclusiveStartKey: from,
          }),
        );
        for (const item of page.Items ?? []) {
          const record = toRecord(item);
          if (seenBy(record, filter)) found.push(record);
        }
        from = page.LastEvaluatedKey;
      } while (from);
      return found;
    },
  };
}
