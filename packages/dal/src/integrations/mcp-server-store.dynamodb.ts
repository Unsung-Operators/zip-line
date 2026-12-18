import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, systemKey, tenantKey } from "../dynamodb/keys.js";
import type { McpServerChanges, McpServerRecord, McpServerStore } from "./mcp-server-store.js";

/**
 * Key design. The server is one item keyed by its id alone, because callers elsewhere (health,
 * OAuth sign-in, the connector) reach a server by id and authorize it themselves:
 * `pk = SYS#McpServer#<serverId>`, `sk = #`, `entity = McpServer`. This is the same item
 * `McpServerHealthStore` updates (its `revision` and `health*` attributes), so a health write and
 * an edit see one revision. Attributes: `id`, `spaceId`, `userId`, `organizationId`, `slug`, the
 * row's other columns (`env`, `files`, `headers`, `args` as native maps and lists), `revision`,
 * `createdAt` and `updatedAt` (epoch ms), `v`. Two small items in the member's partition,
 * `pk = T#<space>#McpServerOwner#<userId>`, point at it:
 * - `sk = Server#<serverId>` lists the member's servers (strongly consistent Query, then
 *   BatchGet of the server items);
 * - `sk = Slug#<slug>` is the uniqueness claim for the slug (`serverId` inside).
 * Access patterns:
 * - create: one TransactWriteItems of the three items, each `attribute_not_exists(pk)`; a failed
 *   slug claim means the slug is taken and nothing is written;
 * - get / listByIds: strongly consistent GetItem / BatchGetItem, then the owner on the item must
 *   be the caller's (another member's server reads as missing);
 * - list for the owner: Query `begins_with(sk, "Server#")` on the owner partition;
 * - update: one UpdateItem conditioned on the item existing, the owner matching and, when named,
 *   `revision = :expected`; it bumps `revision` and `updatedAt`. The slug never changes, so the
 *   owner items never need rewriting.
 * Not covered: removal (it would delete all three items and the server's assignments, which
 * cannot be found from the server without a `gsi1` entry per assignment) and any lookup across
 * members (an organization's servers, "available in this space").
 */
const ENTITY = "McpServer";
const OWNER_ENTITY = "McpServerOwner";
const BATCH = 100;

type Item = Record<string, unknown>;

const serverKey = (id: string) => ({ pk: systemKey(ENTITY, id), sk: SELF_SORT_KEY });
const ownerPk = (spaceId: string, userId: string) => tenantKey(spaceId, OWNER_ENTITY, userId);

const text = (value: unknown): string | null => (typeof value === "string" ? value : null);

function toRecord(item: Item): McpServerRecord {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    userId: String(item.userId),
    organizationId: text(item.organizationId),
    slug: String(item.slug),
    name: String(item.name),
    description: text(item.description) ?? "",
    transport: String(item.transport),
    endpoint: text(item.endpoint),
    command: text(item.command),
    args: item.args ?? [],
    hasArgs: item.hasArgs === true,
    env: item.env ?? {},
    files: item.files ?? {},
    headers: item.headers ?? {},
    secretId: text(item.secretId),
    accountOfId: text(item.accountOfId),
    installId: text(item.installId),
    enabled: item.enabled !== false,
    verbatimResults: item.verbatimResults === true,
    allSpaces: item.allSpaces === true,
    allBots: item.allBots === true,
    revision: Number(item.revision),
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

/** True when the slug claim (the transaction's first item) is what stopped the write. */
function slugTaken(error: unknown): boolean {
  const failure = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return (
    failure.name === "TransactionCanceledException" &&
    failure.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
  );
}

export function createDynamoMcpServerStore(handle: DynamoHandle): McpServerStore {
  async function batchGet(ids: readonly string[]): Promise<Item[]> {
    const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
    type BatchGetCommandOutput = import("@aws-sdk/lib-dynamodb").BatchGetCommandOutput;
    const found: Item[] = [];
    for (let at = 0; at < ids.length; at += BATCH) {
      let keys: Item[] | undefined = ids.slice(at, at + BATCH).map(serverKey);
      while (keys?.length) {
        const result: BatchGetCommandOutput = await handle.doc.send(
          new BatchGetCommand({
            RequestItems: { [handle.table]: { Keys: keys, ConsistentRead: true } },
          }),
        );
        found.push(...(result.Responses?.[handle.table] ?? []));
        keys = result.UnprocessedKeys?.[handle.table]?.Keys;
      }
    }
    return found;
  }

  return {
    async create(input) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const { spaceId, userId, ...fields } = input;
      const id = randomUUID().replaceAll("-", "");
      const now = Date.now();
      const defined = Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      );
      const item = {
        ...serverKey(id),
        entity: ENTITY,
        v: 0,
        description: "",
        args: [],
        hasArgs: false,
        env: {},
        files: {},
        headers: {},
        enabled: true,
        verbatimResults: false,
        allSpaces: false,
        allBots: false,
        healthStatus: "unknown",
        ...defined,
        id,
        spaceId,
        userId,
        revision: 1,
        createdAt: now,
        updatedAt: now,
      };
      const owner = ownerPk(spaceId, userId);
      const absent = "attribute_not_exists(pk)";
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: handle.table,
                  Item: {
                    pk: owner,
                    sk: childSortKey("Slug", input.slug),
                    entity: OWNER_ENTITY,
                    v: 0,
                    serverId: id,
                  },
                  ConditionExpression: absent,
                },
              },
              {
                Put: {
                  TableName: handle.table,
                  Item: {
                    pk: owner,
                    sk: childSortKey("Server", id),
                    entity: OWNER_ENTITY,
                    v: 0,
                    serverId: id,
                  },
                  ConditionExpression: absent,
                },
              },
              { Put: { TableName: handle.table, Item: item, ConditionExpression: absent } },
            ],
          }),
        );
      } catch (error) {
        // The other two keys hold a fresh random id, so only the slug claim can fail this way.
        if (slugTaken(error)) return null;
        throw error;
      }
      return toRecord(item);
    },

    async get({ spaceId, userId, id }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: serverKey(id), ConsistentRead: true }),
      );
      const item = result.Item;
      return item && item.spaceId === spaceId && item.userId === userId ? toRecord(item) : null;
    },

    async listByIds({ spaceId, userId, ids }) {
      const items = await batchGet([...new Set(ids)]);
      return items
        .filter((item) => item.spaceId === spaceId && item.userId === userId)
        .map(toRecord);
    },

    async listForOwner({ spaceId, userId }) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const ids: string[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const result = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            ConsistentRead: true,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
            ExpressionAttributeValues: {
              ":pk": ownerPk(spaceId, userId),
              ":prefix": childSortKey("Server", ""),
            },
            ExclusiveStartKey: start,
          }),
        );
        for (const item of result.Items ?? []) ids.push(String(item.serverId));
        start = result.LastEvaluatedKey;
      } while (start);
      const items = await batchGet(ids);
      return items.map(toRecord).sort((a, b) => a.id.localeCompare(b.id));
    },

    async update({ spaceId, userId, id, changes, expectedRevision }) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const entries = Object.entries(changes as McpServerChanges).filter(
        ([, value]) => value !== undefined,
      );
      const names: Record<string, string> = {};
      const values: Record<string, unknown> = {
        ":space": spaceId,
        ":user": userId,
        ":one": 1,
        ":now": Date.now(),
      };
      const sets = entries.map(([field, value], index) => {
        names[`#f${index}`] = field;
        values[`:f${index}`] = value;
        return `#f${index} = :f${index}`;
      });
      const conditions = ["attribute_exists(pk)", "spaceId = :space", "userId = :user"];
      if (expectedRevision !== undefined) {
        conditions.push("revision = :expected");
        values[":expected"] = expectedRevision;
      }
      try {
        const result = await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: serverKey(id),
            UpdateExpression: `SET ${[...sets, "revision = revision + :one", "updatedAt = :now", "v = v + :one"].join(", ")}`,
            ConditionExpression: conditions.join(" AND "),
            ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
            ExpressionAttributeValues: values,
            ReturnValues: "ALL_NEW",
          }),
        );
        return result.Attributes ? toRecord(result.Attributes) : null;
      } catch (error) {
        if (conditionFailed(error)) return null;
        throw error;
      }
    },
  };
}
