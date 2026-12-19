import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { RunLeaseStatus, RunLeaseStore, RunRef } from "./run-lease-store.js";

/**
 * Key design. One item per run: `pk = T#<space>#Run#<runId>`, `sk = #`. Attributes: `status`,
 * `leaseOwner`, `fence` (counts claims), `leaseExpiresAt` and `wakeAt` (epoch ms), `v`. Every
 * operation is one UpdateItem whose condition is the whole protocol, so a double claim is
 * impossible. The "runs due" scan the pollers do today becomes the event-driven wakeups
 * (epic B-series); a `gsi1` entry (`gsi1pk = SYS#RunDue`, `gsi1sk = <wakeAt>`) is kept only while
 * the run is queued, for the recovery sweeper.
 */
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

  const holderValues = (holder: { workerId: string; fence: number }) => ({
    ":worker": holder.workerId,
    ":fence": holder.fence,
  });
  const holds = "#o = :worker AND #f = :fence";

  return {
    async create(run) {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          ConditionExpression: "attribute_not_exists(pk)",
          Item: {
            ...key(run),
            entity: "Run",
            v: 1,
            botId: run.botId,
            threadId: run.threadId,
            taskId: run.taskId,
            userId: run.userId,
            trigger: run.trigger,
            status: "queued",
            fence: 0,
            ...(run.wakeAt ? { wakeAt: run.wakeAt.getTime() } : {}),
            gsi1pk: "SYS#RunDue",
            gsi1sk: String(run.wakeAt?.getTime() ?? 0).padStart(15, "0"),
          },
        }),
      );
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
      return item !== undefined;
    },
    async claim(ref, { workerId, now, leaseMs }) {
      const at = now.getTime();
      const item = await update(
        ref,
        "ADD #f :one, #v :one SET #s = :leased, #o = :worker, #e = :expires REMOVE #w, #g1, #g2, #er",
        "(#s = :queued AND (attribute_not_exists(#w) OR #w <= :now)) OR (#s IN (:leased, :running) AND #e <= :now)",
        {
          ":leased": "leased",
          ":running": "running",
          ":queued": "queued",
          ":worker": workerId,
          ":now": at,
          ":expires": at + leaseMs,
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
        "ADD #v :one SET #e = :expires",
        `${holds} AND #s IN (:leased, :running) AND #e > :now`,
        {
          ...holderValues(holder),
          ":leased": "leased",
          ":running": "running",
          ":now": at,
          ":expires": at + holder.leaseMs,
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
          : "ADD #v :one SET #s = :status REMOVE #o, #e, #w",
        `${holds} AND #s IN (:leased, :running)`,
        {
          ...holderValues(holder),
          ":leased": "leased",
          ":running": "running",
          ":status": outcome.status,
          ...(requeue
            ? {
                ":due": "SYS#RunDue",
                ":dueAt": String(wakeAt ?? 0).padStart(15, "0"),
                ...(wakeAt === undefined ? {} : { ":wakeAt": wakeAt }),
              }
            : {}),
        },
      );
      return item !== undefined;
    },
  };
}
