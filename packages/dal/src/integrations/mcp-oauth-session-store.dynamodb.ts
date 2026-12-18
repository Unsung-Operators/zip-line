import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, tenantKey } from "../dynamodb/keys.js";
import type { McpOAuthSessionRecord, McpOAuthSessionStore } from "./mcp-oauth-session-store.js";

/**
 * Key design. Every operation on a sign-in session names its actor (space and user), so sessions
 * live in the actor's partition: `pk = T#<space>#McpOAuthActor#<userId>`, `sk = Session#<id>`,
 * `entity = McpOAuthSession`, with the record's fields as attributes (`createdAt` in epoch ms,
 * absent `botId` omitted), `v` and `ttl`. No index is needed and every read is strongly
 * consistent. Access patterns:
 * - count for the actor (the pending cap): Query on the partition, `Select = COUNT`;
 * - find: GetItem, then the `createdAt >= notBefore` check in code;
 * - create: PutItem guarded by `attribute_not_exists(pk)`;
 * - consume: DeleteItem guarded by `attribute_exists(pk)`; exactly one concurrent caller wins;
 * - discard for a server: Query the partition filtered on `serverId`, delete each hit. An actor
 *   holds at most a handful of sessions, so the partition stays small.
 * Expiry is the table's TTL (`ttl`, epoch seconds, one day after creation as a backstop): items
 * linger until DynamoDB removes them, so `find` refuses stale ones itself and the cross-space
 * sweep (`sweepOlderThan`) does nothing here, because it would need a scan.
 */
const ENTITY = "McpOAuthSession";
const TTL_SECONDS = 24 * 60 * 60;

type Item = Record<string, unknown>;

const key = (spaceId: string, userId: string, id: string) => ({
  pk: tenantKey(spaceId, "McpOAuthActor", userId),
  sk: childSortKey("Session", id),
});

function toRecord(item: Item): McpOAuthSessionRecord {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    userId: String(item.userId),
    serverId: String(item.serverId),
    endpoint: String(item.endpoint),
    redirectUri: String(item.redirectUri),
    oauthCiphertext: String(item.oauthCiphertext),
    botId: item.botId === undefined ? null : String(item.botId),
    createdAt: new Date(Number(item.createdAt)),
  };
}

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

export function createDynamoMcpOAuthSessionStore(handle: DynamoHandle): McpOAuthSessionStore {
  async function deleteOne(spaceId: string, userId: string, id: string): Promise<boolean> {
    const { DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new DeleteCommand({
          TableName: handle.table,
          Key: key(spaceId, userId, id),
          ConditionExpression: "attribute_exists(pk)",
        }),
      );
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }

  async function querySessions(
    spaceId: string,
    userId: string,
    options: { serverId?: string; count?: boolean },
  ): Promise<{ ids: string[]; count: number }> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const ids: string[] = [];
    let count = 0;
    let start: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ...(options.serverId ? { FilterExpression: "serverId = :server" } : {}),
          ExpressionAttributeValues: {
            ":pk": tenantKey(spaceId, "McpOAuthActor", userId),
            ":prefix": childSortKey("Session", ""),
            ...(options.serverId ? { ":server": options.serverId } : {}),
          },
          ...(options.count ? { Select: "COUNT" } : {}),
          ExclusiveStartKey: start,
        }),
      );
      count += result.Count ?? 0;
      for (const item of result.Items ?? []) ids.push(String(item.id));
      start = result.LastEvaluatedKey;
    } while (start);
    return { ids, count };
  }

  return {
    async countForActor({ spaceId, userId }) {
      return (await querySessions(spaceId, userId, { count: true })).count;
    },
    async create(input) {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      const createdAt = (input.createdAt ?? new Date()).getTime();
      const item: Item = {
        ...key(input.spaceId, input.userId, input.id),
        entity: ENTITY,
        v: 0,
        id: input.id,
        spaceId: input.spaceId,
        userId: input.userId,
        serverId: input.serverId,
        endpoint: input.endpoint,
        redirectUri: input.redirectUri,
        oauthCiphertext: input.oauthCiphertext,
        createdAt,
        ttl: Math.floor(createdAt / 1000) + TTL_SECONDS,
        ...(input.botId ? { botId: input.botId } : {}),
      };
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: item,
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    },
    async find({ id, spaceId, userId, notBefore }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({
          TableName: handle.table,
          Key: key(spaceId, userId, id),
          ConsistentRead: true,
        }),
      );
      if (!result.Item) return undefined;
      const record = toRecord(result.Item);
      return record.createdAt >= notBefore ? record : undefined;
    },
    consume: ({ id, spaceId, userId }) => deleteOne(spaceId, userId, id),
    async discard({ id, spaceId, userId }) {
      await deleteOne(spaceId, userId, id);
    },
    async discardForServer({ serverId, spaceId, userId }) {
      const { ids } = await querySessions(spaceId, userId, { serverId });
      await Promise.all(ids.map((id) => deleteOne(spaceId, userId, id)));
    },
    async sweepOlderThan() {
      // Expiry is the table's TTL; see the key design above.
    },
  };
}
