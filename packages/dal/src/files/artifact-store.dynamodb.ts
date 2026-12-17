import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { ArtifactRecord, ArtifactStore } from "./artifact-store.js";

/**
 * Key design. One item per artifact: `pk = T#<space>#Artifact#<id>`, `sk = #` (the self sort key),
 * `entity = Artifact`, with the record's fields as attributes (`createdAt` in epoch ms, absent
 * optional fields omitted) and `v`. The space is part of the key, so an id from another space
 * addresses a different, empty item. Only metadata is stored: the file bytes stay in the object
 * store under `storageKey`, and nothing here is encrypted by this layer. Access patterns:
 * - get by id: GetItem (strongly consistent);
 * - get several ids (image blocks of a turn): BatchGetItem in chunks of 100;
 * - create: PutItem guarded by `attribute_not_exists(pk)`;
 * - remove: DeleteItem guarded by `attribute_exists(pk)` returning the old item.
 * Listing a bot's files, version families (`rootArtifactId`) and the client-nonce dedupe are not
 * in this part; they need their own index keys and arrive with the callers that use them.
 */
const BATCH_GET_LIMIT = 100;

type Item = Record<string, unknown>;

const key = (spaceId: string, id: string) => ({
  pk: tenantKey(spaceId, "Artifact", id),
  sk: SELF_SORT_KEY,
});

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
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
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
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return toRecord(item);
    },
    async remove(spaceId, id) {
      const { DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        const result = await handle.doc.send(
          new DeleteCommand({
            TableName: handle.table,
            Key: key(spaceId, id),
            ConditionExpression: "attribute_exists(pk)",
            ReturnValues: "ALL_OLD",
          }),
        );
        return result.Attributes ? toRecord(result.Attributes) : undefined;
      } catch (error) {
        if ((error as { name?: string }).name === "ConditionalCheckFailedException")
          return undefined;
        throw error;
      }
    },
  };
}
