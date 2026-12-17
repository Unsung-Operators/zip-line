import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, tenantKey } from "../dynamodb/keys.js";
import type {
  ScratchpadItemPatch,
  ScratchpadItemRecord,
  ScratchpadScope,
  ScratchpadStore,
} from "./scratchpad-store.js";

/**
 * Key design. One partition per scratchpad, `pk = T#<space>#Scratchpad#<botId>` for the bot's
 * shared list and `T#<space>#Scratchpad#<botId>~<memberUserId>` for a member's private notes, so a
 * scope can only ever read its own items and the member split is a property of the key. Items are
 * `sk = Item#<id>` with `entity = ScratchpadItem`, `id`, `botId`, `userId`, `title`, `status`,
 * `notes`, `createdAt` and `updatedAt` (epoch ms) and `v`. Access patterns:
 * - get, update, remove an item by id: GetItem, conditional UpdateItem, conditional DeleteItem on
 *   the key (a missing item fails the condition, so a wrong scope or id changes nothing);
 * - list a scope, optionally by status: one Query on the partition with `begins_with(sk, "Item#")`
 *   and a status filter, sorted by `updatedAt`/`createdAt` here. A scratchpad is a short list
 *   (the prompt shows at most 40 open items), so the whole partition is cheap to read;
 * - count by status: the same Query with `Select = COUNT`;
 * - open work of a bot across scopes (read by the strategic-initiative routine in a later part,
 *   written now so it needs no backfill): `gsi1pk = Scratchpad#<botId>#<status>`,
 *   `gsi1sk = <updatedAt, 15 digits>#<id>`, rewritten with the item on every write.
 * Reads are strongly consistent. Nothing is scanned.
 */
const ITEM = "Item";
const TIME_WIDTH = 15;
const MAX_ATTEMPTS = 8;

type Item = Record<string, unknown>;

function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

const partition = (scope: ScratchpadScope) =>
  tenantKey(
    scope.spaceId,
    "Scratchpad",
    scope.memberUserId === null ? scope.botId : `${scope.botId}~${scope.memberUserId}`,
  );

const sortKey = (id: string) => childSortKey(ITEM, id);

function bySpread(botId: string, status: string, updatedAt: number, id: string) {
  return {
    gsi1pk: `Scratchpad#${botId}#${status}`,
    gsi1sk: `${String(updatedAt).padStart(TIME_WIDTH, "0")}#${id}`,
  };
}

function toRecord(item: Item): ScratchpadItemRecord {
  return {
    id: String(item.id),
    botId: String(item.botId),
    title: String(item.title),
    status: String(item.status),
    notes: String(item.notes),
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

export function createDynamoScratchpadStore(handle: DynamoHandle): ScratchpadStore {
  async function items(
    scope: ScratchpadScope,
    status: readonly string[] | undefined,
  ): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :item)",
          ...(status
            ? {
                FilterExpression: `#s IN (${status.map((_, i) => `:s${i}`).join(", ")})`,
                ExpressionAttributeNames: { "#s": "status" },
              }
            : {}),
          ExpressionAttributeValues: {
            ":pk": partition(scope),
            ":item": `${ITEM}#`,
            ...Object.fromEntries((status ?? []).map((value, i) => [`:s${i}`, value])),
          },
          ConsistentRead: true,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      found.push(...((page.Items ?? []) as Item[]));
      start = page.LastEvaluatedKey;
    } while (start);
    return found;
  }

  async function read(scope: ScratchpadScope, id: string): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: partition(scope), sk: sortKey(id) },
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }

  return {
    async list(scope, options) {
      if (options?.statuses?.length === 0) return [];
      const rows = (await items(scope, options?.statuses)).map(toRecord);
      return rows.sort(
        (a, b) =>
          b.updatedAt.getTime() - a.updatedAt.getTime() ||
          b.createdAt.getTime() - a.createdAt.getTime(),
      );
    },
    async count(scope, status) {
      return (await items(scope, [status])).length;
    },
    async get(scope, id) {
      const item = await read(scope, id);
      return item ? toRecord(item) : undefined;
    },
    async create(scope, input) {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      const id = randomUUID().replaceAll("-", "");
      const now = Date.now();
      const item: Item = {
        pk: partition(scope),
        sk: sortKey(id),
        ...bySpread(scope.botId, input.status, now, id),
        entity: "ScratchpadItem",
        v: 0,
        id,
        botId: scope.botId,
        userId: input.userId,
        title: input.title,
        status: input.status,
        notes: input.notes,
        createdAt: now,
        updatedAt: now,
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
    async update(scope, id, patch: ScratchpadItemPatch) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      // The status index key depends on the current status, so an update reads the item and
      // writes conditional on its version; a concurrent write makes it read again.
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const existing = await read(scope, id);
        if (!existing) return undefined;
        const now = Math.max(Date.now(), Number(existing.updatedAt));
        const status = patch.status ?? String(existing.status);
        const sets = ["#u = :now", "#v = :next", "#s = :status", "gsi1pk = :gpk", "gsi1sk = :gsk"];
        const names: Record<string, string> = { "#u": "updatedAt", "#v": "v", "#s": "status" };
        const key = bySpread(scope.botId, status, now, id);
        const values: Record<string, unknown> = {
          ":now": now,
          ":next": Number(existing.v) + 1,
          ":seen": existing.v,
          ":status": status,
          ":gpk": key.gsi1pk,
          ":gsk": key.gsi1sk,
        };
        for (const field of ["title", "notes"] as const) {
          if (patch[field] === undefined) continue;
          sets.push(`#${field} = :${field}`);
          names[`#${field}`] = field;
          values[`:${field}`] = patch[field];
        }
        try {
          const result = await handle.doc.send(
            new UpdateCommand({
              TableName: handle.table,
              Key: { pk: partition(scope), sk: sortKey(id) },
              UpdateExpression: `SET ${sets.join(", ")}`,
              ConditionExpression: "#v = :seen",
              ExpressionAttributeNames: names,
              ExpressionAttributeValues: values,
              ReturnValues: "ALL_NEW",
            }),
          );
          return toRecord(result.Attributes as Item);
        } catch (error) {
          if (!conditionFailed(error)) throw error;
        }
      }
      throw new Error(`Scratchpad item ${id} kept changing; gave up updating it.`);
    },
    async remove(scope, id) {
      const { DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        const result = await handle.doc.send(
          new DeleteCommand({
            TableName: handle.table,
            Key: { pk: partition(scope), sk: sortKey(id) },
            ConditionExpression: "attribute_exists(pk)",
            ReturnValues: "ALL_OLD",
          }),
        );
        return result.Attributes ? toRecord(result.Attributes as Item) : undefined;
      } catch (error) {
        if (conditionFailed(error)) return undefined;
        throw error;
      }
    },
  };
}
