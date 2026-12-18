import type { DynamoHandle } from "../dynamodb/client.js";
import { systemKey } from "../dynamodb/keys.js";
import type {
  ComputerLease,
  ComputerLeaseSelector,
  ComputerLeaseStore,
} from "./computer-lease-store.js";

/**
 * Key design (nothing scans):
 *
 * - The lease: `pk = SYS#ComputerLease#<computerId>`, `sk = Bot#<botId>`. One Query on the
 *   partition returns every lease of a computer, the idle and replace checks' question. Leases
 *   are not tenant-keyed: they are looked up by computer, bot or run id alone and never outlive
 *   their computer. Dates are epoch milliseconds; `v` rises with every write.
 * - By bot: the same item carries `gsi1pk = SYS#ComputerLeaseBot#<botId>`,
 *   `gsi1sk = <computerId>`, so "does this bot hold a computer" is one index Query.
 * - By run: a pointer item `pk = SYS#ComputerLeaseRun#<runId>`, `sk = <computerId>#<botId>` is
 *   written in the same transaction as the lease and removed when the lease moves to another
 *   run, so teardown and recovery find a run's leases without a scan. A reader still checks the
 *   lease it points to names that run.
 * - Acquire is a conditional write: create with `attribute_not_exists`, or replace conditioned
 *   on `v` after the guard (expired, or this run's own) held in memory. Losing the
 *   race means another run took it, which is the busy answer. An expired lease keeps its item
 *   (`expire` only moves `expiresAt` to 0), so the fence never restarts.
 * - The index is eventually consistent; every other read here is consistent. Lookups by bot can
 *   therefore miss a lease taken a moment ago, which the callers' own re-checks already cover.
 */
type Item = Record<string, unknown>;

const isConditionFailure = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";
const isCancelled = (error: unknown) =>
  (error as { name?: string }).name === "TransactionCanceledException";

const leaseKey = (computerId: string, botId: string) => ({
  pk: systemKey("ComputerLease", computerId),
  sk: `Bot#${botId}`,
});
const runPointerKey = (runId: string, computerId: string, botId: string) => ({
  pk: systemKey("ComputerLeaseRun", runId),
  sk: `${computerId}#${botId}`,
});

const toLease = (item: Item): ComputerLease => ({
  computerId: item.computerId as string,
  botId: item.botId as string,
  runId: item.runId as string,
  fence: Number(item.fence),
  expiresAt: new Date(Number(item.expiresAt)),
  createdAt: new Date(Number(item.createdAt)),
  updatedAt: new Date(Number(item.updatedAt)),
});

function toItem(lease: ComputerLease, v: number): Item {
  return {
    ...leaseKey(lease.computerId, lease.botId),
    entity: "ComputerLease",
    v,
    computerId: lease.computerId,
    botId: lease.botId,
    runId: lease.runId,
    fence: lease.fence,
    expiresAt: lease.expiresAt.getTime(),
    createdAt: lease.createdAt.getTime(),
    updatedAt: lease.updatedAt.getTime(),
    gsi1pk: systemKey("ComputerLeaseBot", lease.botId),
    gsi1sk: lease.computerId,
  };
}

function matches(lease: ComputerLease, selector: ComputerLeaseSelector): boolean {
  if (selector.computerId && lease.computerId !== selector.computerId) return false;
  if (selector.botIds && !selector.botIds.includes(lease.botId)) return false;
  if (selector.runIds && !selector.runIds.includes(lease.runId)) return false;
  if (selector.exceptBotId && lease.botId === selector.exceptBotId) return false;
  if (selector.exceptRunId && lease.runId === selector.exceptRunId) return false;
  if (selector.fence !== undefined && lease.fence !== selector.fence) return false;
  if (selector.liveAt && lease.expiresAt.getTime() <= selector.liveAt.getTime()) return false;
  return true;
}

export function createDynamoComputerLeaseStore(handle: DynamoHandle): ComputerLeaseStore {
  async function readItem(key: { pk: string; sk: string }): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: key, ConsistentRead: true }),
    );
    return result.Item as Item | undefined;
  }

  async function query(input: { pk: string; index?: boolean; skPrefix?: string }): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const hash = input.index ? "gsi1pk" : "pk";
    const range = input.index ? "gsi1sk" : "sk";
    const items: Item[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ...(input.index ? { IndexName: "gsi1" } : { ConsistentRead: true }),
          KeyConditionExpression: input.skPrefix
            ? `${hash} = :pk AND begins_with(${range}, :sk)`
            : `${hash} = :pk`,
          ExpressionAttributeValues: {
            ":pk": input.pk,
            ...(input.skPrefix ? { ":sk": input.skPrefix } : {}),
          },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((page.Items ?? []) as Item[]));
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return items;
  }

  /** Candidates from the cheapest access path the selector allows, before it filters. */
  async function candidates(selector: ComputerLeaseSelector): Promise<ComputerLease[]> {
    if (selector.computerId) {
      return (
        await query({ pk: systemKey("ComputerLease", selector.computerId), skPrefix: "Bot#" })
      ).map(toLease);
    }
    if (selector.botIds) {
      const pages = await Promise.all(
        selector.botIds.map((botId) =>
          query({ pk: systemKey("ComputerLeaseBot", botId), index: true }),
        ),
      );
      return pages.flat().map(toLease);
    }
    if (selector.runIds) {
      const pointers = (
        await Promise.all(
          selector.runIds.map((runId) => query({ pk: systemKey("ComputerLeaseRun", runId) })),
        )
      ).flat();
      const leases = await Promise.all(
        pointers.map(async (pointer) => {
          const item = await readItem(
            leaseKey(pointer.computerId as string, pointer.botId as string),
          );
          return item ? toLease(item) : undefined;
        }),
      );
      return leases.filter((lease): lease is ComputerLease => lease !== undefined);
    }
    throw new Error("A lease selector needs a computer, bots or runs.");
  }

  const find = async (selector: ComputerLeaseSelector) =>
    (await candidates(selector)).filter((lease) => matches(lease, selector));

  return {
    async get(computerId, botId) {
      const item = await readItem(leaseKey(computerId, botId));
      return item ? toLease(item) : undefined;
    },
    list: find,

    async acquire(input) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const existingItem = await readItem(leaseKey(input.computerId, input.botId));
      const existing = existingItem ? toLease(existingItem) : undefined;
      if (
        existing &&
        existing.expiresAt.getTime() > input.now.getTime() &&
        !(input.reclaimOwnRun && existing.runId === input.runId)
      ) {
        return undefined;
      }
      const lease: ComputerLease = {
        computerId: input.computerId,
        botId: input.botId,
        runId: input.runId,
        fence: existing
          ? existing.fence + 1
          : typeof input.firstFence === "function"
            ? await input.firstFence()
            : input.firstFence,
        expiresAt: input.expiresAt,
        createdAt: existing?.createdAt ?? input.now,
        updatedAt: input.now,
      };
      const transact = [
        {
          Put: {
            TableName: handle.table,
            Item: toItem(lease, Number(existingItem?.v ?? 0) + 1),
            ...(existingItem
              ? {
                  ConditionExpression: "v = :v",
                  ExpressionAttributeValues: { ":v": existingItem.v },
                }
              : { ConditionExpression: "attribute_not_exists(pk)" }),
          },
        },
        {
          Put: {
            TableName: handle.table,
            Item: {
              ...runPointerKey(lease.runId, lease.computerId, lease.botId),
              entity: "ComputerLeaseRun",
              computerId: lease.computerId,
              botId: lease.botId,
            },
          },
        },
        ...(existing && existing.runId !== lease.runId
          ? [
              {
                Delete: {
                  TableName: handle.table,
                  Key: runPointerKey(existing.runId, lease.computerId, lease.botId),
                },
              },
            ]
          : []),
      ];
      try {
        await handle.doc.send(new TransactWriteCommand({ TransactItems: transact }));
        return lease.fence;
      } catch (error) {
        if (isCancelled(error)) return undefined;
        throw error;
      }
    },

    async extend(holder, now, expiresAt) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: leaseKey(holder.computerId, holder.botId),
            UpdateExpression: "SET expiresAt = :next, updatedAt = :now ADD v :one",
            ConditionExpression: "runId = :run AND fence = :fence AND expiresAt > :nowMs",
            ExpressionAttributeValues: {
              ":next": expiresAt.getTime(),
              ":now": now.getTime(),
              ":nowMs": now.getTime(),
              ":run": holder.runId,
              ":fence": holder.fence,
              ":one": 1,
            },
          }),
        );
        return true;
      } catch (error) {
        if (isConditionFailure(error)) return false;
        throw error;
      }
    },

    async expire(selector) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      let changed = 0;
      for (const lease of await find(selector)) {
        if (lease.expiresAt.getTime() === 0) continue;
        try {
          await handle.doc.send(
            new UpdateCommand({
              TableName: handle.table,
              Key: leaseKey(lease.computerId, lease.botId),
              UpdateExpression: "SET expiresAt = :zero ADD v :one",
              // Only the lease that matched: a newer holder must not be expired by mistake.
              ConditionExpression: "runId = :run AND fence = :fence",
              ExpressionAttributeValues: {
                ":zero": 0,
                ":run": lease.runId,
                ":fence": lease.fence,
                ":one": 1,
              },
            }),
          );
          changed += 1;
        } catch (error) {
          if (!isConditionFailure(error)) throw error;
        }
      }
      return changed;
    },

    async deleteForBots(botIds) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      for (const lease of await find({ botIds })) {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              { Delete: { TableName: handle.table, Key: leaseKey(lease.computerId, lease.botId) } },
              {
                Delete: {
                  TableName: handle.table,
                  Key: runPointerKey(lease.runId, lease.computerId, lease.botId),
                },
              },
            ],
          }),
        );
      }
    },
  };
}
