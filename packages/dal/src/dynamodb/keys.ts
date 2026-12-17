/**
 * DynamoDB key design conventions (every area follows them):
 *
 * - One table per stage, `pk` (string) + `sk` (string), plus one sparse index `gsi1` on
 *   `gsi1pk` + `gsi1sk` for the second access pattern an item needs. `ttl` (epoch seconds) is the
 *   table's expiry attribute. Nothing relies on scans.
 * - Every item of a tenant starts its `pk` with `T#<spaceId>#`, so tenant isolation is a property
 *   of how keys are built (`tenantKey`), not of each query. Stores never accept a bare `pk`.
 *   Items that belong to no tenant (locks, system records) use the `SYS#` prefix.
 * - `pk` = `<tenant>#<Entity>#<id>`; `sk` = `#` for the item itself, or `<Child>#<id>` for
 *   children that are read together with it (one Query returns the parent and its children).
 * - Items carry `entity` (the model name) and `v` (an integer bumped on every write; conditional
 *   updates use it for optimistic concurrency).
 * - Counters and aggregates the Postgres code computes on demand are maintained as attributes
 *   updated in the same write.
 * - A unit of work may touch at most 100 items (TransactWriteItems limit).
 */
export const DYNAMO_TRANSACTION_ITEM_LIMIT = 100;

const SEPARATOR = "#";

function part(value: string, label: string): string {
  if (value === "" || value.includes(SEPARATOR)) {
    throw new Error(`Key part ${label} must be non-empty and contain no "${SEPARATOR}"`);
  }
  return value;
}

/** The partition key for an item of `tenantId` (a space id). */
export function tenantKey(tenantId: string, entity: string, id: string): string {
  return ["T", part(tenantId, "tenantId"), part(entity, "entity"), part(id, "id")].join(SEPARATOR);
}

/** The partition key for an item that belongs to no tenant. */
export function systemKey(entity: string, id: string): string {
  return ["SYS", part(entity, "entity"), id].join(SEPARATOR);
}

/** True when `pk` belongs to `tenantId`; stores check it on every item they read. */
export function belongsToTenant(pk: string, tenantId: string): boolean {
  return pk.startsWith(`T${SEPARATOR}${tenantId}${SEPARATOR}`);
}

export const SELF_SORT_KEY = "#";
export function childSortKey(child: string, id: string): string {
  return `${part(child, "child")}${SEPARATOR}${id}`;
}
