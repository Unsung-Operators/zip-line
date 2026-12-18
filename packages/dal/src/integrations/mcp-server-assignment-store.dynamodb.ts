import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, tenantKey } from "../dynamodb/keys.js";
import type {
  McpServerAssignmentRecord,
  McpServerAssignmentStore,
} from "./mcp-server-assignment-store.js";

/**
 * Key design. Every operation names its owner (space and member), so a member's assignments share
 * one partition: `pk = T#<space>#McpAssignmentOwner#<userId>`, `sk = Bot#<botId>#<serverId>`,
 * `entity = McpServerAssignment`, attributes `botId`, `serverId`, `allowAllTools`, `allowedTools`
 * (list of strings), `v`. Ids are generated and never contain `#`, which is what makes the sort
 * key unambiguous. No index is needed and every read is strongly consistent. Access patterns:
 * - list for a bot: Query `begins_with(sk, "Bot#<botId>#")`;
 * - assign: PutItem guarded by `attribute_not_exists(pk)`; when the item already exists it is
 *   read back and left alone, so existing tool limits survive (as `upsert ... update: {}` does);
 * - copy to a bot: Query the source bot, then one guarded PutItem per assignment (a target that
 *   already has the server keeps its own). A member holds a handful of assignments per bot.
 * Not covered: "which bots hold this server" (the server's side of the relation); the callers
 * that need it (choosing a server's bots) are not on this store yet and would add an item on
 * `gsi1` (`gsi1pk` = the server, `gsi1sk` = the bot).
 */
const ENTITY = "McpServerAssignment";

type Item = Record<string, unknown>;

const ownerKey = (spaceId: string, userId: string) =>
  tenantKey(spaceId, "McpAssignmentOwner", userId);
const sortKey = (botId: string, serverId: string) => childSortKey("Bot", `${botId}#${serverId}`);

function toRecord(item: Item): McpServerAssignmentRecord {
  return {
    botId: String(item.botId),
    serverId: String(item.serverId),
    allowAllTools: item.allowAllTools === true,
    allowedTools: Array.isArray(item.allowedTools) ? item.allowedTools.map(String) : [],
  };
}

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

export function createDynamoMcpServerAssignmentStore(
  handle: DynamoHandle,
): McpServerAssignmentStore {
  async function listForBot(spaceId: string, userId: string, botId: string) {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: McpServerAssignmentRecord[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: {
            ":pk": ownerKey(spaceId, userId),
            ":prefix": childSortKey("Bot", `${botId}#`),
          },
          ExclusiveStartKey: start,
        }),
      );
      for (const item of result.Items ?? []) found.push(toRecord(item));
      start = result.LastEvaluatedKey;
    } while (start);
    return found;
  }

  /** Writes the item unless it exists; returns the item that stands afterwards. */
  async function putIfAbsent(
    spaceId: string,
    userId: string,
    value: McpServerAssignmentRecord,
  ): Promise<McpServerAssignmentRecord> {
    const { GetCommand, PutCommand } = await import("@aws-sdk/lib-dynamodb");
    const Key = { pk: ownerKey(spaceId, userId), sk: sortKey(value.botId, value.serverId) };
    try {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: {
            ...Key,
            entity: ENTITY,
            v: 0,
            botId: value.botId,
            serverId: value.serverId,
            allowAllTools: value.allowAllTools,
            allowedTools: [...value.allowedTools],
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return value;
    } catch (error) {
      if (!conditionFailed(error)) throw error;
    }
    const existing = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key, ConsistentRead: true }),
    );
    return existing.Item ? toRecord(existing.Item) : value;
  }

  return {
    listForBot: ({ spaceId, userId, botId }) => listForBot(spaceId, userId, botId),
    assign: ({ spaceId, userId, botId, serverId }) =>
      putIfAbsent(spaceId, userId, { botId, serverId, allowAllTools: true, allowedTools: [] }),
    async copyToBot({ spaceId, userId, fromBotId, toBotId }) {
      const source = await listForBot(spaceId, userId, fromBotId);
      await Promise.all(
        source.map((item) => putIfAbsent(spaceId, userId, { ...item, botId: toBotId })),
      );
    },
  };
}
