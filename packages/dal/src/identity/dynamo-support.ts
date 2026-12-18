import type { DynamoHandle } from "../dynamodb/client.js";

type Item = Record<string, unknown>;
const BATCH = 100;

export const text = (value: unknown): string | null => (typeof value === "string" ? value : null);
export const toMs = (value: Date | null | undefined): number | null | undefined =>
  value instanceof Date ? value.getTime() : value;
export const fromMs = (value: unknown): Date | null =>
  value === null || value === undefined ? null : new Date(Number(value));

export function conditionFailed(error: unknown): boolean {
  return (error as { name?: string }).name === "ConditionalCheckFailedException";
}

/** True when the transaction was cancelled because its first item's condition failed. */
export function firstItemRejected(error: unknown): boolean {
  const failure = error as { name?: string; CancellationReasons?: Array<{ Code?: string }> };
  return (
    failure.name === "TransactionCanceledException" &&
    failure.CancellationReasons?.[0]?.Code === "ConditionalCheckFailed"
  );
}

/** Strongly consistent BatchGet of items by key, in any order, retrying unprocessed keys. */
export async function batchGetItems(
  handle: DynamoHandle,
  keys: ReadonlyArray<{ pk: string; sk: string }>,
): Promise<Item[]> {
  const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
  type Output = import("@aws-sdk/lib-dynamodb").BatchGetCommandOutput;
  const found: Item[] = [];
  for (let at = 0; at < keys.length; at += BATCH) {
    let pending: Item[] | undefined = keys.slice(at, at + BATCH);
    while (pending?.length) {
      const result: Output = await handle.doc.send(
        new BatchGetCommand({
          RequestItems: { [handle.table]: { Keys: pending, ConsistentRead: true } },
        }),
      );
      found.push(...(result.Responses?.[handle.table] ?? []));
      pending = result.UnprocessedKeys?.[handle.table]?.Keys;
    }
  }
  return found;
}

/** Strongly consistent Query of every item in a partition whose sort key starts with `prefix`. */
export async function queryPrefix(
  handle: DynamoHandle,
  pk: string,
  prefix: string,
): Promise<Item[]> {
  const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
  const items: Item[] = [];
  let start: Record<string, unknown> | undefined;
  do {
    const result = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        ConsistentRead: true,
        KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
        ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
        ExclusiveStartKey: start,
      }),
    );
    items.push(...(result.Items ?? []));
    start = result.LastEvaluatedKey;
  } while (start);
  return items;
}

/**
 * Conditional UpdateItem that sets `changes` (undefined skipped), `updatedAt` when asked, and bumps
 * `v`. `guards` are extra equality conditions on stored attributes. Returns the new item, or null
 * when the item is missing or a guard fails.
 */
export async function updateItem(
  handle: DynamoHandle,
  key: { pk: string; sk: string },
  changes: Record<string, unknown>,
  options: { guards?: Record<string, unknown>; touch?: boolean } = {},
): Promise<Item | null> {
  const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = { ":one": 1 };
  const sets = Object.entries(changes)
    .filter(([, value]) => value !== undefined)
    .map(([field, value], index) => {
      names[`#f${index}`] = field;
      values[`:f${index}`] = value;
      return `#f${index} = :f${index}`;
    });
  const conditions = ["attribute_exists(pk)"];
  Object.entries(options.guards ?? {}).forEach(([field, value], index) => {
    names[`#g${index}`] = field;
    values[`:g${index}`] = value;
    conditions.push(`#g${index} = :g${index}`);
  });
  if (options.touch) {
    sets.push("updatedAt = :now");
    values[":now"] = Date.now();
  }
  sets.push("v = v + :one");
  try {
    const result = await handle.doc.send(
      new UpdateCommand({
        TableName: handle.table,
        Key: key,
        UpdateExpression: `SET ${sets.join(", ")}`,
        ConditionExpression: conditions.join(" AND "),
        ExpressionAttributeNames: Object.keys(names).length ? names : undefined,
        ExpressionAttributeValues: values,
        ReturnValues: "ALL_NEW",
      }),
    );
    return result.Attributes ?? null;
  } catch (error) {
    if (conditionFailed(error)) return null;
    throw error;
  }
}
