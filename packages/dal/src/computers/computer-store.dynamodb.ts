import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type {
  ComputerCreate,
  ComputerGuard,
  ComputerPatch,
  ComputerRow,
  ComputerStore,
  RunningComputer,
} from "./computer-store.js";

/**
 * Key design (nothing scans):
 *
 * - The computer: `pk = SYS#Computer#<id>`, `sk = #`. Computers are looked up by bare id all over
 *   (jobs, leases, sandboxes), and outlive their space and user, so the row is not tenant-keyed;
 *   `spaceId` is an attribute. Dates are epoch milliseconds, byte counts plain numbers, and a
 *   null field is simply absent. `v` rises with every write.
 * - Unique keys are their own items, written in the same transaction as the row so a lookup is
 *   one consistent read and uniqueness is a condition, not a check:
 *   `SYS#ComputerScope#<scopeKey>` and `SYS#ComputerHome#<homeKey>`, each holding `computerId`.
 *   The scope key and home key never change, so these items never move. (`homeStorageId` and
 *   `homeDiskId` are unique in Postgres too; they are random or provider-issued ids, so nothing
 *   enforces that here.)
 * - Sparse `gsi1` serves "what is running": while a non-`desktop` computer is `running` or
 *   `suspending` with a `runningSince`, `gsi1pk = SYS#ComputerRunning`, `gsi1sk = <id>`. The
 *   attributes come off in the same write that stops it. The index is eventually consistent, so
 *   a computer started a moment ago can be missed by one sweep; reconcile runs every minute.
 * - `update` is a read, a guard check in memory and a `Put` conditioned on `v`, retried when
 *   another writer got in between. That is the compare-and-set `updateMany` gives Postgres,
 *   and it recomputes the index attributes from the whole new row.
 */
const RUNNING_INDEX = "SYS#ComputerRunning";
const LIVE_STATES = ["running", "suspending"];
const ATTEMPTS = 6;

type Item = Record<string, unknown>;

const DATE_FIELDS = [
  "homeRevisionAt",
  "autoRecoveredAt",
  "controlLeaseExpiresAt",
  "runningSince",
  "runningSizeSince",
  "createdAt",
  "updatedAt",
] as const;
const BIGINT_FIELDS = ["diskUsedBytes", "diskFreeBytes"] as const;
const NUMBER_FIELDS = ["controlFence", "screenGeneration", "diskDismissedPercent"] as const;

const isConditionFailure = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";
const isCancelled = (error: unknown) =>
  (error as { name?: string }).name === "TransactionCanceledException";

const rowKey = (id: string) => ({ pk: systemKey("Computer", id), sk: SELF_SORT_KEY });
const scopeKeyOf = (scopeKey: string) => ({
  pk: systemKey("ComputerScope", scopeKey),
  sk: SELF_SORT_KEY,
});
const homeKeyOf = (homeKey: string) => ({
  pk: systemKey("ComputerHome", homeKey),
  sk: SELF_SORT_KEY,
});

function toRow(item: Item): ComputerRow {
  const row: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(item)) {
    if (name === "pk" || name === "sk" || name === "gsi1pk" || name === "gsi1sk") continue;
    if (name === "entity" || name === "v") continue;
    row[name] = value;
  }
  for (const name of DATE_FIELDS)
    row[name] = item[name] === undefined ? null : new Date(Number(item[name]));
  for (const name of BIGINT_FIELDS)
    row[name] = item[name] === undefined ? null : BigInt(item[name] as number);
  for (const name of NUMBER_FIELDS) {
    row[name] =
      item[name] === undefined ? (name === "diskDismissedPercent" ? null : 0) : Number(item[name]);
  }
  for (const name of NULLABLE_STRINGS) row[name] = (item[name] as string | undefined) ?? null;
  return row as ComputerRow;
}

const NULLABLE_STRINGS = [
  "homeStorageId",
  "homeStorageKey",
  "homeStorageRevision",
  "homeDiskProvider",
  "homeDiskId",
  "homeDiskMountTokenId",
  "providerRef",
  "controlLeaseId",
  "controlBotId",
  "controlUserId",
  "screenUrl",
  "runningSize",
  "maintenanceId",
  "memberBotId",
] as const;

function toItem(row: ComputerRow, v: number): Item {
  const item: Item = { ...rowKey(row.id), entity: "Computer", v };
  for (const [name, value] of Object.entries(row)) {
    if (value === null || value === undefined) continue;
    if (value instanceof Date) item[name] = value.getTime();
    else if (typeof value === "bigint") item[name] = Number(value);
    else item[name] = value;
  }
  if (LIVE_STATES.includes(row.state) && row.runningSince && row.kind !== "desktop") {
    item.gsi1pk = RUNNING_INDEX;
    item.gsi1sk = row.id;
  }
  return item;
}

const sameInstant = (a: Date | null, b: Date | null) =>
  (a?.getTime() ?? null) === (b?.getTime() ?? null);

function guardHolds(row: ComputerRow, guard: ComputerGuard | undefined): boolean {
  if (!guard) return true;
  if (guard.state !== undefined) {
    const states = typeof guard.state === "string" ? [guard.state] : guard.state;
    if (!states.includes(row.state)) return false;
  }
  if (guard.updatedAt !== undefined && !sameInstant(guard.updatedAt, row.updatedAt)) return false;
  if (guard.maintenanceId !== undefined && guard.maintenanceId !== row.maintenanceId) return false;
  if (guard.providerRef !== undefined && guard.providerRef !== row.providerRef) return false;
  if (guard.controlLeaseId !== undefined && guard.controlLeaseId !== row.controlLeaseId) {
    return false;
  }
  return true;
}

export function createDynamoComputerStore(handle: DynamoHandle): ComputerStore {
  async function readItem(key: { pk: string; sk: string }): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: key, ConsistentRead: true }),
    );
    return result.Item as Item | undefined;
  }

  async function readItemById(id: string) {
    return readItem(rowKey(id));
  }

  async function viaPointer(key: { pk: string; sk: string }): Promise<ComputerRow | undefined> {
    const pointer = await readItem(key);
    if (!pointer) return undefined;
    const item = await readItemById(pointer.computerId as string);
    return item ? toRow(item) : undefined;
  }

  return {
    async get(id) {
      const item = await readItemById(id);
      return item ? toRow(item) : undefined;
    },
    getByScopeKey: (scopeKey) => viaPointer(scopeKeyOf(scopeKey)),
    getByHomeKey: (homeKey) => viaPointer(homeKeyOf(homeKey)),

    async ensure(input: ComputerCreate): Promise<ComputerRow> {
      const existing = await viaPointer(scopeKeyOf(input.scopeKey));
      if (existing) return existing;
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const now = new Date();
      const row: ComputerRow = {
        id: `computer${randomUUID().replaceAll("-", "")}`,
        spaceId: input.spaceId,
        userId: input.userId,
        scope: input.scope,
        scopeKey: input.scopeKey,
        homeKey: input.homeKey,
        homeRevision: "empty",
        homeRevisionAt: null,
        autoRecoveredAt: null,
        restorePending: false,
        homeStorageId: null,
        homeStorageKey: null,
        homeStorageRevision: null,
        homeDiskProvider: null,
        homeDiskId: null,
        homeDiskMountTokenId: null,
        kind: input.kind,
        providerRef: null,
        state: "stopped",
        controlHolder: "none",
        controlLeaseId: null,
        controlLeaseExpiresAt: null,
        controlBotId: null,
        controlUserId: null,
        controlFence: 0,
        screenUrl: null,
        screenGeneration: 0,
        runningSince: null,
        size: "standard",
        runningSize: null,
        runningSizeSince: null,
        diskUsedBytes: null,
        diskFreeBytes: null,
        diskDismissedPercent: null,
        ownConnection: false,
        maintenanceId: null,
        memberBotId: input.memberBotId ?? null,
        createdAt: now,
        updatedAt: now,
      };
      const unique = { ConditionExpression: "attribute_not_exists(pk)" };
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              { Put: { TableName: handle.table, Item: toItem(row, 1), ...unique } },
              {
                Put: {
                  TableName: handle.table,
                  Item: {
                    ...scopeKeyOf(row.scopeKey),
                    entity: "ComputerScope",
                    computerId: row.id,
                  },
                  ...unique,
                },
              },
              {
                Put: {
                  TableName: handle.table,
                  Item: { ...homeKeyOf(row.homeKey), entity: "ComputerHome", computerId: row.id },
                  ...unique,
                },
              },
            ],
          }),
        );
        return row;
      } catch (error) {
        if (!isCancelled(error)) throw error;
        const winner = await viaPointer(scopeKeyOf(input.scopeKey));
        if (winner) return winner;
        throw new Error(`Home key ${input.homeKey} already belongs to another computer`);
      }
    },

    async update(id, patch: ComputerPatch, guard) {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const item = await readItemById(id);
        if (!item) return false;
        const current = toRow(item);
        if (!guardHolds(current, guard)) return false;
        const next: ComputerRow = {
          ...current,
          ...patch,
          updatedAt: patch.updatedAt ?? new Date(),
        };
        try {
          await handle.doc.send(
            new PutCommand({
              TableName: handle.table,
              Item: toItem(next, Number(item.v) + 1),
              ConditionExpression: "attribute_exists(pk) AND v = :v",
              ExpressionAttributeValues: { ":v": item.v },
            }),
          );
          return true;
        } catch (error) {
          if (!isConditionFailure(error)) throw error;
        }
      }
      throw new Error(`Computer ${id} kept changing under this update`);
    },

    async delete(id) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      for (let attempt = 0; attempt < ATTEMPTS; attempt += 1) {
        const item = await readItemById(id);
        if (!item) return false;
        const row = toRow(item);
        try {
          await handle.doc.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: handle.table,
                    Key: rowKey(id),
                    ConditionExpression: "attribute_exists(pk) AND v = :v",
                    ExpressionAttributeValues: { ":v": item.v },
                  },
                },
                { Delete: { TableName: handle.table, Key: scopeKeyOf(row.scopeKey) } },
                { Delete: { TableName: handle.table, Key: homeKeyOf(row.homeKey) } },
              ],
            }),
          );
          return true;
        } catch (error) {
          if (!isCancelled(error)) throw error;
        }
      }
      throw new Error(`Computer ${id} kept changing under this delete`);
    },

    async listRunning(): Promise<RunningComputer[]> {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const rows: RunningComputer[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :pk",
            ExpressionAttributeValues: { ":pk": RUNNING_INDEX },
            ExclusiveStartKey: startKey,
          }),
        );
        for (const item of (page.Items ?? []) as Item[]) {
          const row = toRow(item);
          if (row.runningSince) rows.push(row as RunningComputer);
        }
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      return rows;
    },
  };
}
