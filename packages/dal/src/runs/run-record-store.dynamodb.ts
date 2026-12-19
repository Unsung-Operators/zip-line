import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { routineRunActivityUpdate } from "../routines/routine-run-activity.js";
import type { RunRef } from "./run-lease-store.js";
import type { NewRunRecord, RunChanges, RunRecord, RunRecordStore } from "./run-record-store.js";

/**
 * Key design. The run is the item `RunLeaseStore` already keeps (`pk = T#<space>#Run#<id>`, `sk = #`);
 * this store adds the descriptive attributes to it, so one item is the whole run and a claim sees
 * what a create wrote. Two helper items are written in the same transaction as the run:
 *
 * - `T#<space>#RunNonce#<encoded nonce>`: points at the run id; its absence condition makes
 *   a repeated client nonce return the first run, as the Postgres unique index does.
 * - `T#<space>#ThreadRuns#<thread>`, `sk = Run#<createdAt 15 digits>#<runId>`: the thread's run
 *   list, newest first by reading backwards. It holds only the run id, so it never goes stale;
 *   the run items are read with a batch get.
 *
 * Times are epoch milliseconds. `update` only touches the descriptive attributes, never status or
 * lease attributes.
 */
const DATE_FIELDS = ["firstResponseAt", "startedAt", "completedAt"] as const;
const TEXT_FIELDS = [
  "error",
  "checkpoint",
  "runSize",
  "modelProvider",
  "modelId",
  "thinkingLevel",
  "promptVersion",
] as const;

const isCode = (error: unknown, name: string) => (error as { name?: string }).name === name;
const text = (item: Record<string, unknown>, name: string) =>
  typeof item[name] === "string" ? (item[name] as string) : null;
const time = (item: Record<string, unknown>, name: string) =>
  item[name] === undefined || item[name] === null ? null : new Date(Number(item[name]));

function toRecord(item: Record<string, unknown>, spaceId: string): RunRecord {
  const createdAt = time(item, "createdAt") ?? new Date(0);
  return {
    spaceId,
    id: String(item.runId ?? String(item.pk).split("#")[3]),
    botId: String(item.botId),
    threadId: String(item.threadId),
    taskId: String(item.taskId),
    userId: String(item.userId),
    trigger: String(item.trigger),
    status: String(item.status),
    error: text(item, "error"),
    checkpoint: text(item, "checkpoint"),
    runSize: text(item, "runSize"),
    clientNonce: text(item, "clientNonce"),
    sourceMessageId: text(item, "sourceMessageId"),
    routineId: text(item, "routineId"),
    modelProvider: text(item, "modelProvider"),
    modelId: text(item, "modelId"),
    thinkingLevel: text(item, "thinkingLevel"),
    modelPinned: item.modelPinned === true,
    promptVersion: text(item, "promptVersion"),
    wakeAt: time(item, "wakeAt"),
    firstResponseAt: time(item, "firstResponseAt"),
    startedAt: time(item, "startedAt"),
    completedAt: time(item, "completedAt"),
    createdAt,
    updatedAt: time(item, "updatedAt") ?? createdAt,
  };
}

const pad = (n: number) => String(n).padStart(15, "0");

export function createDynamoRunRecordStore(handle: DynamoHandle): RunRecordStore {
  const key = (ref: RunRef) => ({
    pk: tenantKey(ref.spaceId, "Run", ref.runId),
    sk: SELF_SORT_KEY,
  });
  const nonceKey = (spaceId: string, nonce: string) => ({
    pk: tenantKey(spaceId, "RunNonce", encodeURIComponent(nonce)),
    sk: SELF_SORT_KEY,
  });

  async function get(ref: RunRef): Promise<RunRecord | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const { Item } = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: key(ref), ConsistentRead: true }),
    );
    return Item ? toRecord(Item, ref.spaceId) : undefined;
  }

  async function getByNonce(input: { spaceId: string; clientNonce: string }) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const { Item } = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: nonceKey(input.spaceId, input.clientNonce),
        ConsistentRead: true,
      }),
    );
    if (!Item) return undefined;
    return get({ spaceId: input.spaceId, runId: String(Item.runId) });
  }

  async function write(run: NewRunRecord, createdAt: number, withRoutine: boolean) {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    const optional: Record<string, unknown> = {};
    const set = (name: string, value: unknown) => {
      if (value !== undefined) optional[name] = value;
    };
    set("routineId", withRoutine ? run.routineId : undefined);
    set("wakeAt", run.wakeAt?.getTime());
    set("clientNonce", run.clientNonce);
    set("sourceMessageId", run.sourceMessageId);
    set("modelProvider", run.modelProvider);
    set("modelId", run.modelId);
    set("thinkingLevel", run.thinkingLevel);
    set("promptVersion", run.promptVersion);
    set("runSize", run.runSize);
    const items: NonNullable<
      ConstructorParameters<typeof TransactWriteCommand>[0]["TransactItems"]
    > = [
      {
        Put: {
          TableName: handle.table,
          ConditionExpression: "attribute_not_exists(pk)",
          Item: {
            ...key(run),
            entity: "Run",
            v: 1,
            runId: run.runId,
            botId: run.botId,
            threadId: run.threadId,
            taskId: run.taskId,
            userId: run.userId,
            trigger: run.trigger,
            status: "queued",
            fence: 0,
            modelPinned: run.modelPinned ?? false,
            createdAt,
            updatedAt: createdAt,
            gsi1pk: "SYS#RunDue",
            gsi1sk: pad(run.wakeAt?.getTime() ?? 0),
            ...optional,
          },
        },
      },
      {
        Put: {
          TableName: handle.table,
          Item: {
            pk: tenantKey(run.spaceId, "ThreadRuns", run.threadId),
            sk: `Run#${pad(createdAt)}#${run.runId}`,
            entity: "ThreadRun",
            v: 1,
            runId: run.runId,
          },
        },
      },
    ];
    if (run.clientNonce) {
      items.push({
        Put: {
          TableName: handle.table,
          ConditionExpression: "attribute_not_exists(pk)",
          Item: {
            ...nonceKey(run.spaceId, run.clientNonce),
            entity: "RunNonce",
            v: 1,
            runId: run.runId,
          },
        },
      });
    }
    if (withRoutine && run.routineId) {
      items.push({
        Update: {
          TableName: handle.table,
          ...routineRunActivityUpdate(run.spaceId, run.routineId, { busy: 1, now: createdAt }),
        },
      });
    }
    await handle.doc.send(new TransactWriteCommand({ TransactItems: items }));
  }

  return {
    async create(run) {
      const createdAt = Date.now();
      try {
        await write(run, createdAt, Boolean(run.routineId));
      } catch (error) {
        if (!isCode(error, "TransactionCanceledException")) throw error;
        const existing = run.clientNonce
          ? await getByNonce({ spaceId: run.spaceId, clientNonce: run.clientNonce })
          : undefined;
        if (existing) return { run: existing, created: false };
        if (!run.routineId) throw error;
        // A routine deleted meanwhile has nothing to hold busy: the run stands alone.
        await write(run, createdAt, false);
      }
      const stored = await get(run);
      if (!stored) throw new Error(`Run ${run.runId} was not stored.`);
      return { run: stored, created: true };
    },
    get,
    getByNonce,
    async update(ref, changes: RunChanges) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const names: Record<string, string> = { "#v": "v" };
      const values: Record<string, unknown> = { ":now": Date.now(), ":one": 1 };
      const sets = ["updatedAt = :now"];
      const removes: string[] = [];
      let n = 0;
      const apply = (field: string, value: unknown) => {
        if (value === undefined) return;
        const alias = `#f${n}`;
        names[alias] = field;
        if (value === null) {
          removes.push(alias);
        } else {
          sets.push(`${alias} = :v${n}`);
          values[`:v${n}`] = value;
        }
        n += 1;
      };
      for (const field of TEXT_FIELDS) apply(field, changes[field]);
      for (const field of DATE_FIELDS) {
        const value = changes[field];
        apply(field, value === undefined || value === null ? value : value.getTime());
      }
      apply("modelPinned", changes.modelPinned);
      try {
        const result = await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: key(ref),
            UpdateExpression: `SET ${sets.join(", ")}${removes.length ? ` REMOVE ${removes.join(", ")}` : ""} ADD #v :one`,
            ConditionExpression: "attribute_exists(pk)",
            ExpressionAttributeNames: names,
            ExpressionAttributeValues: values,
            ReturnValues: "ALL_NEW",
          }),
        );
        return result.Attributes ? toRecord(result.Attributes, ref.spaceId) : undefined;
      } catch (error) {
        if (isCode(error, "ConditionalCheckFailedException")) return undefined;
        throw error;
      }
    },
    async listByThread({ spaceId, threadId, statuses, limit }) {
      const { QueryCommand, BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
      const wanted = statuses ? new Set(statuses) : undefined;
      const found: RunRecord[] = [];
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :run)",
            ExpressionAttributeValues: {
              ":pk": tenantKey(spaceId, "ThreadRuns", threadId),
              ":run": "Run#",
            },
            ScanIndexForward: false,
            ExclusiveStartKey: startKey,
            Limit: 100,
          }),
        );
        startKey = page.LastEvaluatedKey;
        const ids = (page.Items ?? []).map((item) => String(item.runId));
        if (ids.length > 0) {
          const batch = await handle.doc.send(
            new BatchGetCommand({
              RequestItems: {
                [handle.table]: {
                  Keys: ids.map((runId) => key({ spaceId, runId })),
                  ConsistentRead: true,
                },
              },
            }),
          );
          const byId = new Map(
            (batch.Responses?.[handle.table] ?? []).map((item) => {
              const record = toRecord(item, spaceId);
              return [record.id, record] as const;
            }),
          );
          for (const id of ids) {
            const record = byId.get(id);
            if (record && (!wanted || wanted.has(record.status))) found.push(record);
          }
        }
      } while (startKey && (limit === undefined || found.length < limit));
      return limit === undefined ? found : found.slice(0, limit);
    },
  };
}
