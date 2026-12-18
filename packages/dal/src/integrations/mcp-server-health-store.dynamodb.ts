import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type { McpServerHealthStore } from "./mcp-server-health-store.js";
import { normalizeHealthUpdate } from "./mcp-server-health-store.js";

/**
 * Key design. One item per MCP server, `pk = SYS#McpServer#<serverId>`, `sk = #`, `entity =
 * McpServer`. Servers are looked up by id alone and may belong to a space, a user in a space or
 * an organization, so the item is keyed by the id (no tenant prefix); callers authorize the id
 * before calling, as they do for the Postgres row. Attributes: `revision`, `healthStatus`,
 * `healthMessage`, `healthToolCount`, `healthCheckedAt` (epoch ms, absent until first checked) and
 * `v`. Access patterns:
 * - record: one conditional UpdateItem on the key. The condition is `attribute_exists(pk)` (a gone
 *   server changes nothing), `revision = :rev` when the caller names one, and, for an observation
 *   time, `healthCheckedAt` absent or `<=` it. A failed condition returns false.
 * - get: one strongly consistent GetItem.
 * `createDynamoMcpServerHealthItem` writes the item a future McpServerStore will own, for tests.
 * Nothing is queried or scanned.
 */
const ENTITY = "McpServer";

const key = (serverId: string) => ({ pk: systemKey(ENTITY, serverId), sk: SELF_SORT_KEY });

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

/** Seeds a server item (what the McpServerStore will write when the row moves to DynamoDB). */
export async function createDynamoMcpServerHealthItem(
  handle: DynamoHandle,
  serverId: string,
  revision = 1,
): Promise<void> {
  const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
  await handle.doc.send(
    new PutCommand({
      TableName: handle.table,
      Item: {
        ...key(serverId),
        entity: ENTITY,
        v: 0,
        revision,
        healthStatus: "unknown",
      },
      ConditionExpression: "attribute_not_exists(pk)",
    }),
  );
}

export function createDynamoMcpServerHealthStore(handle: DynamoHandle): McpServerHealthStore {
  return {
    async record(serverId, update, options) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const row = normalizeHealthUpdate(update);
      const at = (options?.observedAt ?? new Date()).getTime();
      const conditions = ["attribute_exists(pk)"];
      const values: Record<string, unknown> = {
        ":status": row.status,
        ":at": at,
        ":one": 1,
        ":zero": 0,
      };
      const sets = [
        "healthStatus = :status",
        "healthCheckedAt = :at",
        "v = if_not_exists(v, :zero) + :one",
      ];
      const removes: string[] = [];
      for (const [attribute, value] of [
        ["healthMessage", row.message],
        ["healthToolCount", row.toolCount],
      ] as const) {
        if (value === null) removes.push(attribute);
        else {
          sets.push(`${attribute} = :${attribute}`);
          values[`:${attribute}`] = value;
        }
      }
      if (options?.revision !== undefined) {
        conditions.push("revision = :rev");
        values[":rev"] = options.revision;
      }
      if (options?.observedAt) {
        conditions.push("(attribute_not_exists(healthCheckedAt) OR healthCheckedAt <= :at)");
      }
      try {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: key(serverId),
            UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""}`,
            ConditionExpression: conditions.join(" AND "),
            ExpressionAttributeValues: values,
          }),
        );
        return true;
      } catch (error) {
        if (conditionFailed(error)) return false;
        throw error;
      }
    },
    async get(serverId) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: key(serverId), ConsistentRead: true }),
      );
      const item = result.Item;
      if (!item) return undefined;
      return {
        serverId,
        revision: Number(item.revision),
        status: String(item.healthStatus ?? "unknown"),
        message: item.healthMessage === undefined ? null : String(item.healthMessage),
        toolCount: item.healthToolCount === undefined ? null : Number(item.healthToolCount),
        checkedAt:
          item.healthCheckedAt === undefined ? null : new Date(Number(item.healthCheckedAt)),
      };
    },
  };
}
