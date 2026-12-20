import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { routineRunActivityUpdate } from "../routines/routine-run-activity.js";
import type { RunLeaseStatus, RunLeaseStore, RunRef } from "./run-lease-store.js";

/**
 * Key design. One item per run: `pk = T#<space>#Run#<runId>`, `sk = #`. Attributes: `status`,
 * `leaseOwner`, `fence` (counts claims), `leaseExpiresAt` and `wakeAt` (epoch ms), `v`. Every
 * operation is one UpdateItem whose condition is the whole protocol, so a double claim is
 * impossible. The "runs due" scan the pollers do today becomes the event-driven wakeups
 * (epic B-series). A `gsi1` entry serves the recovery sweeper (`run-sweeper.dynamodb.ts`): while the
 * run is queued it is `SYS#RunDue` / `<wakeAt>`, while leased or running `SYS#RunLeased` /
 * `<leaseExpiresAt>`, and a finished or cancelled run has none.
 */
export const RUN_DUE_INDEX = "SYS#RunDue";
export const RUN_LEASED_INDEX = "SYS#RunLeased";
/** Index sort keys are epoch milliseconds, zero padded so they sort as text. */
export const runIndexTime = (epochMs: number) => String(epochMs).padStart(15, "0");

const NAMES: Record<string, string> = {
  "#s": "status",
  "#o": "leaseOwner",
  "#f": "fence",
  "#e": "leaseExpiresAt",
  "#w": "wakeAt",
  "#v": "v",
  "#er": "error",
  "#g1": "gsi1pk",
  "#g2": "gsi1sk",
};

/** DynamoDB rejects a request that declares a name it never uses. */
function usedNames(text: string): Record<string, string> {
  return Object.fromEntries(
    Object.entries(NAMES).filter(([alias]) => new RegExp(`${alias}(?![0-9a-z])`).test(text)),
  );
}

export function createDynamoRunLeaseStore(handle: DynamoHandle): RunLeaseStore {
  const key = (ref: RunRef) => ({
    pk: tenantKey(ref.spaceId, "Run", ref.runId),
    sk: SELF_SORT_KEY,
  });

  async function update(
    ref: RunRef,
    expression: string,
    condition: string,
    values: Record<string, unknown>,
  ) {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      const result = await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: key(ref),
          UpdateExpression: expression,
          ConditionExpression: `attribute_exists(pk) AND (${condition})`,
          ExpressionAttributeNames: usedNames(`${expression} ${condition}`),
          ExpressionAttributeValues: { ":one": 1, ...values },
          ReturnValues: "ALL_NEW",
        }),
      );
      return result.Attributes;
    } catch (error) {
      if ((error as { name?: string }).name === "ConditionalCheckFailedException") return undefined;
      throw error;
    }
  }

  /** Takes the finished run off its routine's busy count; a routine that is gone needs nothing. */
  async function finished(item: Record<string, unknown> | undefined, ref: RunRef) {
    const routineId = item?.routineId;
    if (typeof routineId !== "string") return;
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          ...routineRunActivityUpdate(ref.spaceId, routineId, { busy: -1, now: Date.now() }),
        }),
      );
    } catch (error) {
      if ((error as { name?: string }).name !== "ConditionalCheckFailedException") throw error;
    }
  }

  const holderValues = (holder: { workerId: string; fence: number }) => ({
    ":worker": holder.workerId,
    ":fence": holder.fence,
  });
  const holds = "#o = :worker AND #f = :fence";

  return {
    async create(run) {
      const { PutCommand, TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const item = (routineId: string | undefined) => ({
        ...key(run),
        entity: "Run",
        v: 1,
        botId: run.botId,
        threadId: run.threadId,
        taskId: run.taskId,
        userId: run.userId,
        trigger: run.trigger,
        ...(routineId ? { routineId } : {}),
        status: "queued",
        fence: 0,
        ...(run.wakeAt ? { wakeAt: run.wakeAt.getTime() } : {}),
        gsi1pk: RUN_DUE_INDEX,
        gsi1sk: runIndexTime(run.wakeAt?.getTime() ?? 0),
      });
      const plain = async () => {
        await handle.doc.send(
          new PutCommand({
            TableName: handle.table,
            ConditionExpression: "attribute_not_exists(pk)",
            Item: item(undefined),
          }),
        );
      };
      if (!run.routineId) return plain();
      // The run and the routine's busy count are one transaction, so a delete of the routine
      // either sees this run or fails its version condition.
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: handle.table,
                  ConditionExpression: "attribute_not_exists(pk)",
                  Item: item(run.routineId),
                },
              },
              {
                Update: {
                  TableName: handle.table,
                  ...routineRunActivityUpdate(run.spaceId, run.routineId, {
                    busy: 1,
                    now: Date.now(),
                  }),
                },
              },
            ],
          }),
        );
      } catch (error) {
        if ((error as { name?: string }).name !== "TransactionCanceledException") throw error;
        // A routine deleted meanwhile has nothing to hold busy: the run stands alone. Any other
        // reason (the run exists) shows up again on the plain write.
        await plain();
      }
    },
    async get(ref) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const { Item } = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: key(ref), ConsistentRead: true }),
      );
      if (!Item) return undefined;
      return {
        status: Item.status as RunLeaseStatus,
        leaseOwner: (Item.leaseOwner as string | undefined) ?? null,
        fence: Number(Item.fence),
        leaseExpiresAt: Item.leaseExpiresAt ? new Date(Number(Item.leaseExpiresAt)) : null,
        wakeAt: Item.wakeAt ? new Date(Number(Item.wakeAt)) : null,
      };
    },
    async getOutcome(ref) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const { Item } = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: key(ref), ConsistentRead: true }),
      );
      if (!Item) return undefined;
      return {
        status: Item.status as string,
        error: (Item.error as string | undefined) ?? null,
        leaseExpiresAt: Item.leaseExpiresAt ? new Date(Number(Item.leaseExpiresAt)) : null,
      };
    },
    async cancel(ref, options) {
      const error = options?.error;
      const item = await update(
        ref,
        `ADD #v :one SET #s = :cancelled${error === undefined ? "" : ", #er = :error"} REMOVE #o, #e, #w, #g1, #g2${error === undefined ? ", #er" : ""}`,
        "#s IN (:queued, :leased, :running)",
        {
          ":cancelled": "cancelled",
          ":queued": "queued",
          ":leased": "leased",
          ":running": "running",
          ...(error === undefined ? {} : { ":error": error }),
        },
      );
      if (item) await finished(item, ref);
      return item !== undefined;
    },
    async claim(ref, { workerId, now, leaseMs }) {
      const at = now.getTime();
      const item = await update(
        ref,
        "ADD #f :one, #v :one SET #s = :leased, #o = :worker, #e = :expires, #g1 = :leasedIndex, #g2 = :expiresKey REMOVE #w, #er",
        "(#s = :queued AND (attribute_not_exists(#w) OR #w <= :now)) OR (#s IN (:leased, :running) AND #e <= :now)",
        {
          ":leased": "leased",
          ":running": "running",
          ":queued": "queued",
          ":worker": workerId,
          ":now": at,
          ":expires": at + leaseMs,
          ":leasedIndex": RUN_LEASED_INDEX,
          ":expiresKey": runIndexTime(at + leaseMs),
        },
      );
      return item ? { fence: Number(item.fence) } : undefined;
    },
    async start(ref, holder) {
      const item = await update(ref, "ADD #v :one SET #s = :running", `${holds} AND #s = :leased`, {
        ...holderValues(holder),
        ":running": "running",
        ":leased": "leased",
      });
      return item !== undefined;
    },
    async heartbeat(ref, holder) {
      const at = holder.now.getTime();
      const item = await update(
        ref,
        "ADD #v :one SET #e = :expires, #g2 = :expiresKey",
        `${holds} AND #s IN (:leased, :running) AND #e > :now`,
        {
          ...holderValues(holder),
          ":leased": "leased",
          ":running": "running",
          ":now": at,
          ":expires": at + holder.leaseMs,
          ":expiresKey": runIndexTime(at + holder.leaseMs),
        },
      );
      return item !== undefined;
    },
    async release(ref, holder, outcome) {
      const requeue = outcome.status === "queued";
      const wakeAt = requeue ? outcome.wakeAt?.getTime() : undefined;
      const item = await update(
        ref,
        requeue
          ? `ADD #v :one SET #s = :status, #g1 = :due, #g2 = :dueAt${wakeAt === undefined ? "" : ", #w = :wakeAt"} REMOVE #o, #e${wakeAt === undefined ? ", #w" : ""}`
          : "ADD #v :one SET #s = :status REMOVE #o, #e, #w, #g1, #g2",
        `${holds} AND #s IN (:leased, :running)`,
        {
          ...holderValues(holder),
          ":leased": "leased",
          ":running": "running",
          ":status": outcome.status,
          ...(requeue
            ? {
                ":due": RUN_DUE_INDEX,
                ":dueAt": runIndexTime(wakeAt ?? 0),
                ...(wakeAt === undefined ? {} : { ":wakeAt": wakeAt }),
              }
            : {}),
        },
      );
      if (item && !requeue) await finished(item, ref);
      return item !== undefined;
    },
  };
}
