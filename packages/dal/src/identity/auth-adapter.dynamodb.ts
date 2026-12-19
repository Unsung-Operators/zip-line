import { createAdapterFactory } from "@better-auth/core/db/adapter";
import type { DynamoHandle } from "../dynamodb/client.js";
import type { AuthRow, AuthWhere } from "./auth-adapter-where.js";
import { compareRows, pinnedValues, rowMatches } from "./auth-adapter-where.js";
import { batchGetItems, conditionFailed } from "./dynamo-support.js";

/**
 * The auth library's database on DynamoDB (D4, epic #1): users, sessions, accounts, verification
 * codes, passkeys, API keys, OAuth records and every other model the library and its plugins
 * keep, behind the library's own adapter interface, so `createAuth` needs no other change.
 *
 * Key design (no tenant: these rows exist before anyone has a space):
 * - a row: `pk = SYS#Auth#<model>#<id>`, `sk = #`, the library's fields under `data`, `v` bumped
 *   on every write, and `gsi1pk = SYS#AuthModel#<model>`, `gsi1sk = <id>` to list a model;
 * - an index entry for each lookup field (unique, indexed or referencing fields such as
 *   `session.token`, `user.email`, `account.userId`): `pk = SYS#AuthIdx#<model>#<field>#<value
 *   lowercased>`, `sk = <id>`, written and removed in the same transaction as the row;
 * - `session` and `verification` rows carry `ttl` (their expiry plus a week) so DynamoDB removes them.
 * A lookup on an indexed field is one Query plus a BatchGet. A lookup on any other field reads
 * the model through `gsi1` and filters, which is only used for rare admin lookups.
 * Every update and delete is conditional on `v`, so a concurrent writer makes it re-read and
 * re-check its where clause: that is what makes single-use tokens and counters atomic.
 */
type Item = Record<string, unknown>;
const ALWAYS_INDEXED = new Set(["userId", "email", "token", "identifier", "key", "slug"]);
const MAX_INDEXED_VALUE = 400;
const MAX_ATTEMPTS = 8;
const TTL_MODELS = new Set(["session", "verification"]);
const TTL_GRACE_SECONDS = 7 * 24 * 3600;

const rowKey = (model: string, id: string) => ({ pk: `SYS#Auth#${model}#${id}`, sk: "#" });
const indexKey = (model: string, field: string, value: string, id: string) => ({
  pk: `SYS#AuthIdx#${model}#${field}#${value.toLowerCase()}`,
  sk: id,
});

function ttlOf(model: string, row: AuthRow): number | undefined {
  if (!TTL_MODELS.has(model)) return undefined;
  const expires = typeof row.expiresAt === "string" ? Date.parse(row.expiresAt) : Number.NaN;
  return Number.isNaN(expires) ? undefined : Math.floor(expires / 1000) + TTL_GRACE_SECONDS;
}

export function createDynamoAuthAdapter(handle: DynamoHandle) {
  return createAdapterFactory({
    config: {
      adapterId: "dynamodb",
      adapterName: "DynamoDB adapter",
      usePlural: false,
      supportsJSON: false,
      supportsDates: false,
      supportsBooleans: true,
      supportsArrays: false,
      transaction: false,
    },
    adapter: ({ getFieldAttributes }) => {
      const isIndexed = (model: string) => (field: string) => {
        if (field === "id") return false;
        if (ALWAYS_INDEXED.has(field)) return true;
        const attributes = getFieldAttributes({ model, field });
        return Boolean(attributes?.unique || attributes?.index || attributes?.references);
      };

      function indexKeysOf(model: string, row: AuthRow) {
        const indexed = isIndexed(model);
        const keys: Array<{ pk: string; sk: string }> = [];
        for (const [field, value] of Object.entries(row)) {
          if (typeof value !== "string" || value === "" || value.length > MAX_INDEXED_VALUE)
            continue;
          if (indexed(field)) keys.push(indexKey(model, field, value, String(row.id)));
        }
        return keys;
      }

      async function pageQuery(input: Record<string, unknown>): Promise<Item[]> {
        const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
        const found: Item[] = [];
        let start: Record<string, unknown> | undefined;
        do {
          const page = await handle.doc.send(
            new QueryCommand({
              TableName: handle.table,
              ...input,
              ...(start ? { ExclusiveStartKey: start } : {}),
            }),
          );
          found.push(...(page.Items ?? []));
          start = page.LastEvaluatedKey;
        } while (start);
        return found;
      }

      /** Every stored row of `model` that matches `where`, with its write version. */
      async function load(
        model: string,
        where: readonly AuthWhere[],
      ): Promise<Array<{ row: AuthRow; v: number }>> {
        let items: Item[];
        const idClause =
          !where.some((c) => c.connector === "OR") &&
          where.find((c) => c.field === "id" && (c.operator ?? "eq") === "eq");
        const pinned = pinnedValues(where, isIndexed(model));
        if (idClause && typeof idClause.value === "string") {
          items = await batchGetItems(handle, [rowKey(model, idClause.value)]);
        } else if (pinned) {
          const ids = new Set<string>();
          for (const value of pinned.values) {
            if (value.length > MAX_INDEXED_VALUE) continue;
            const entries = await pageQuery({
              KeyConditionExpression: "pk = :pk",
              ExpressionAttributeValues: {
                ":pk": indexKey(model, pinned.field, value, "x").pk,
              },
              ConsistentRead: true,
            });
            for (const entry of entries) ids.add(String(entry.sk));
          }
          items = await batchGetItems(
            handle,
            [...ids].map((id) => rowKey(model, id)),
          );
        } else {
          items = await pageQuery({
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :pk",
            ExpressionAttributeValues: { ":pk": `SYS#AuthModel#${model}` },
          });
        }
        const found: Array<{ row: AuthRow; v: number }> = [];
        for (const item of items) {
          const row = item.data as AuthRow | undefined;
          if (row && rowMatches(row, where)) found.push({ row, v: Number(item.v ?? 0) });
        }
        return found;
      }

      async function write(
        model: string,
        next: AuthRow,
        previous: { row: AuthRow; v: number } | undefined,
      ): Promise<void> {
        const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
        const id = String(next.id);
        const ttl = ttlOf(model, next);
        const nextKeys = indexKeysOf(model, next);
        const previousKeys = previous ? indexKeysOf(model, previous.row) : [];
        const same = (a: { pk: string; sk: string }, b: { pk: string; sk: string }) =>
          a.pk === b.pk && a.sk === b.sk;
        const items: NonNullable<
          ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
        > = [
          {
            Put: {
              TableName: handle.table,
              Item: {
                ...rowKey(model, id),
                gsi1pk: `SYS#AuthModel#${model}`,
                gsi1sk: id,
                entity: "AuthRow",
                model,
                v: (previous?.v ?? 0) + 1,
                data: next,
                ...(ttl ? { ttl } : {}),
              },
              ...(previous
                ? {
                    ConditionExpression: "v = :v",
                    ExpressionAttributeValues: { ":v": previous.v },
                  }
                : { ConditionExpression: "attribute_not_exists(pk)" }),
            },
          },
        ];
        for (const key of previousKeys) {
          if (!nextKeys.some((k) => same(k, key))) {
            items.push({ Delete: { TableName: handle.table, Key: key } });
          }
        }
        for (const key of nextKeys) {
          if (!previousKeys.some((k) => same(k, key))) {
            items.push({
              Put: {
                TableName: handle.table,
                Item: { ...key, entity: "AuthIndex", model, ...(ttl ? { ttl } : {}) },
              },
            });
          }
        }
        await handle.doc.send(new TransactWriteCommand({ TransactItems: items }));
      }

      async function remove(model: string, current: { row: AuthRow; v: number }): Promise<void> {
        const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: handle.table,
                  Key: rowKey(model, String(current.row.id)),
                  ConditionExpression: "v = :v",
                  ExpressionAttributeValues: { ":v": current.v },
                },
              },
              ...indexKeysOf(model, current.row).map((key) => ({
                Delete: { TableName: handle.table, Key: key },
              })),
            ],
          }),
        );
      }

      /** Applies `change` to every matching row; a row another writer changed is re-read and re-checked. */
      async function mutate(
        model: string,
        where: readonly AuthWhere[],
        change: (row: AuthRow) => AuthRow | null,
        only?: number,
      ): Promise<AuthRow[]> {
        const done: AuthRow[] = [];
        const settled = new Set<string>();
        for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt += 1) {
          const rows = (await load(model, where)).filter((r) => !settled.has(String(r.row.id)));
          if (rows.length === 0) return done;
          let conflicted = false;
          for (const current of rows) {
            if (only !== undefined && done.length >= only) return done;
            const next = change(current.row);
            try {
              if (next === null) await remove(model, current);
              else await write(model, next, current);
            } catch (error) {
              if (
                (error as { name?: string }).name === "TransactionCanceledException" ||
                conditionFailed(error)
              ) {
                conflicted = true;
                continue;
              }
              throw error;
            }
            settled.add(String(current.row.id));
            done.push(next ?? current.row);
          }
          if (!conflicted) return done;
        }
        throw new Error(`Auth ${model} row kept changing under concurrent writers`);
      }

      return {
        create: async ({ model, data }) => {
          await write(model, data as AuthRow, undefined);
          return data;
        },
        findOne: async ({ model, where }) => {
          const [first] = await load(model, where);
          return (first?.row ?? null) as never;
        },
        findMany: async ({ model, where, sortBy, limit, offset }) => {
          let rows = (await load(model, where ?? [])).map((r) => r.row);
          if (sortBy) {
            const sign = sortBy.direction === "asc" ? 1 : -1;
            rows = rows.sort((a, b) => sign * compareRows(a, b, sortBy.field));
          }
          rows = rows.slice(offset ?? 0, limit === undefined ? undefined : (offset ?? 0) + limit);
          return rows as never;
        },
        count: async ({ model, where }) => (await load(model, where ?? [])).length,
        update: async ({ model, where, update }) => {
          if (where.length === 0) return null;
          const [first] = await mutate(
            model,
            where,
            (row) => ({ ...row, ...(update as AuthRow) }),
            1,
          );
          return (first ?? null) as never;
        },
        updateMany: async ({ model, where, update }) =>
          (await mutate(model, where, (row) => ({ ...row, ...(update as AuthRow) }))).length,
        delete: async ({ model, where }) => {
          if (where.length === 0) return;
          await mutate(model, where, () => null, 1);
        },
        deleteMany: async ({ model, where }) => (await mutate(model, where, () => null)).length,
        consumeOne: async ({ model, where }) => {
          const [first] = await mutate(model, where, () => null, 1);
          return (first ?? null) as never;
        },
        incrementOne: async ({ model, where, increment, set }) => {
          const [first] = await mutate(
            model,
            where,
            (row) => {
              const next: AuthRow = { ...row, ...(set as AuthRow | undefined) };
              for (const [field, delta] of Object.entries(increment)) {
                next[field] = (typeof row[field] === "number" ? (row[field] as number) : 0) + delta;
              }
              return next;
            },
            1,
          );
          return (first ?? null) as never;
        },
      };
    },
  });
}
