import { randomUUID } from "node:crypto";
import { MEDIA_OPERATION_KINDS } from "@rakazo/db";
import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type {
  UsageAggregate,
  UsageEntry,
  UsageMeasure,
  UsageRow,
  UsageScope,
  UsageStore,
  UsageSummary,
} from "./usage-store.js";

/**
 * Key design. One partition per (space, user, funding source):
 * `pk = T#<space>#Usage#<funding>:<userId>`.
 *
 * | item           | sk                             | access pattern it serves                      |
 * | -------------- | ------------------------------ | --------------------------------------------- |
 * | record         | `Rec#<createdAt ms, 15>#<id>`  | newest N records: one Query, descending, Limit |
 * | call marker    | `Call#<callId>`                | a record is appended once per provider call    |
 * | run marker     | `Run#<parentRunId or runId>`   | counts distinct runs without reading records   |
 * | total counter  | `Total`                        | the summary's overall figures: one GetItem     |
 * | model counter  | `Model#<provider>#<model>`     | the per-model figures: one Query on `Model#`   |
 *
 * Replaces the SQL aggregates of the Postgres implementation. Counter items hold `calls`, a
 * `sum_<measure>` and a `n_<measure>` (records carrying that figure) for the four measures,
 * `media`, `mediaUnpriced`, and (on `Total`) `runs`. `append` is one TransactWriteItems: the
 * record, its call marker (conditional, so a retried call is ignored), the first-seen run marker
 * with the `runs` increment, and ADD updates to the counters, so a counter can never disagree
 * with the records. A race on a marker cancels the transaction and the append reads again. The
 * tenant prefix keeps one space's usage out of another's query. Nothing is scanned.
 */
const MEASURES = ["inputTokens", "outputTokens", "totalTokens", "costUsd"] as const;
const TIME_WIDTH = 15;
const MAX_ATTEMPTS = 8;
const MEDIA = new Set<string>(MEDIA_OPERATION_KINDS);

type Item = Record<string, unknown>;

const partition = (scope: UsageScope) =>
  tenantKey(scope.spaceId, "Usage", `${scope.fundingSource}:${scope.userId}`);
const recordSk = (ms: number, id: string) => `Rec#${String(ms).padStart(TIME_WIDTH, "0")}#${id}`;
// Provider and model names are free text; keep "#" out of sort keys' structure.
const safe = (value: string) => value.replaceAll("%", "%25").replaceAll("#", "%23");
const modelSk = (provider: string, model: string) => `Model#${safe(provider)}#${safe(model)}`;

const num = (value: unknown) => (typeof value === "number" ? value : 0);

function toRow(item: Item): UsageRow {
  const text = (key: string) => (typeof item[key] === "string" ? (item[key] as string) : null);
  const figure = (key: string) => (typeof item[key] === "number" ? (item[key] as number) : null);
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    userId: String(item.userId),
    provider: String(item.provider),
    model: String(item.model),
    operationKind: String(item.operationKind),
    botId: text("botId"),
    runId: text("runId"),
    parentRunId: text("parentRunId"),
    inputTokens: figure("inputTokens"),
    outputTokens: figure("outputTokens"),
    cacheReadTokens: figure("cacheReadTokens"),
    cacheWriteTokens: figure("cacheWriteTokens"),
    cacheWrite1hTokens: figure("cacheWrite1hTokens"),
    reasoningTokens: figure("reasoningTokens"),
    totalTokens: figure("totalTokens"),
    costUsd: figure("costUsd"),
    costSource: text("costSource"),
    pricingVersion: text("pricingVersion"),
    usageSource: text("usageSource"),
    callId: text("callId"),
    operationId: text("operationId"),
    agentId: text("agentId"),
    createdAt: new Date(Number(item.createdAt)),
  };
}

function toAggregate(item: Item | undefined): UsageAggregate {
  const by = (prefix: string) =>
    Object.fromEntries(MEASURES.map((m) => [m, num(item?.[`${prefix}_${m}`])])) as Record<
      UsageMeasure,
      number
    >;
  return {
    calls: num(item?.calls),
    sums: by("sum"),
    counts: by("n"),
    mediaCalls: num(item?.media),
    mediaUnpriced: num(item?.mediaUnpriced),
  };
}

/** ADD expression and values bumping one counter item for `entry`. */
function bump(entry: UsageEntry, extra: Record<string, number> = {}) {
  const add: Record<string, number> = { calls: 1, ...extra };
  for (const m of MEASURES) {
    const value = entry[m];
    if (typeof value === "number") {
      add[`sum_${m}`] = value;
      add[`n_${m}`] = 1;
    }
  }
  if (MEDIA.has(entry.operationKind)) {
    add.media = 1;
    if (typeof entry.costUsd !== "number") add.mediaUnpriced = 1;
  }
  const keys = Object.keys(add);
  return {
    expression: `ADD ${keys.map((k, i) => `#a${i} :a${i}`).join(", ")} SET entity = :entity`,
    names: Object.fromEntries(keys.map((k, i) => [`#a${i}`, k])),
    values: {
      ...Object.fromEntries(keys.map((k, i) => [`:a${i}`, add[k]])),
      ":entity": "UsageCounter",
    },
  };
}

function cancelled(error: unknown): boolean {
  return (error as { name?: string }).name === "TransactionCanceledException";
}

export function createDynamoUsageStore(handle: DynamoHandle): UsageStore {
  async function exists(pk: string, sk: string): Promise<boolean> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: { pk, sk }, ConsistentRead: true }),
    );
    return Boolean(result.Item);
  }

  return {
    async append(entry) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const scope = entry as UsageScope;
      const pk = partition(scope);
      const id = entry.id ?? randomUUID();
      const createdAt = (entry.createdAt ?? new Date()).getTime();
      const runKey = entry.parentRunId ?? entry.runId ?? null;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        if (entry.callId && (await exists(pk, `Call#${entry.callId}`))) return false;
        const newRun = runKey ? !(await exists(pk, `Run#${runKey}`)) : false;
        const items: unknown[] = [
          {
            Put: {
              TableName: handle.table,
              Item: {
                ...Object.fromEntries(Object.entries(entry).filter(([, v]) => v !== undefined)),
                createdAt,
                pk,
                sk: recordSk(createdAt, id),
                id,
                entity: "UsageRecord",
                v: 1,
              },
            },
          },
        ];
        if (entry.callId)
          items.push({
            Put: {
              TableName: handle.table,
              Item: { pk, sk: `Call#${entry.callId}`, entity: "UsageCall", v: 1 },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          });
        if (runKey && newRun)
          items.push({
            Put: {
              TableName: handle.table,
              Item: { pk, sk: `Run#${runKey}`, entity: "UsageRun", v: 1 },
              ConditionExpression: "attribute_not_exists(pk)",
            },
          });
        for (const [sk, extra] of [
          ["Total", newRun ? { runs: 1 } : {}],
          [modelSk(entry.provider, entry.model), {}],
        ] as const) {
          const b = bump(entry, extra);
          items.push({
            Update: {
              TableName: handle.table,
              Key: { pk, sk },
              UpdateExpression: b.expression,
              ExpressionAttributeNames: b.names,
              ExpressionAttributeValues: {
                ...b.values,
                ...(sk.startsWith("Model#")
                  ? { ":provider": entry.provider, ":model": entry.model }
                  : {}),
              },
            },
          });
        }
        // Model counters carry the unescaped names so a query need not decode the sort key.
        const modelUpdate = (items[items.length - 1] as { Update: Record<string, unknown> }).Update;
        modelUpdate.UpdateExpression = `${modelUpdate.UpdateExpression}, provider = :provider, model = :model`;
        try {
          await handle.doc.send(new TransactWriteCommand({ TransactItems: items as never[] }));
          return true;
        } catch (error) {
          if (!cancelled(error)) throw error;
        }
      }
      throw new Error("Usage record could not be appended: too much contention.");
    },
    async listRecent(scope, limit) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const found: Item[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :rec)",
            ExpressionAttributeValues: { ":pk": partition(scope), ":rec": "Rec#" },
            ScanIndexForward: false,
            Limit: limit - found.length,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        found.push(...((page.Items ?? []) as Item[]));
        start = page.LastEvaluatedKey;
      } while (start && found.length < limit);
      return found.map(toRow);
    },
    async summarize(scope): Promise<UsageSummary> {
      const { GetCommand, QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const pk = partition(scope);
      const total = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: { pk, sk: "Total" }, ConsistentRead: true }),
      );
      const models: UsageSummary["models"] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :model)",
            ExpressionAttributeValues: { ":pk": pk, ":model": "Model#" },
            ConsistentRead: true,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        for (const item of (page.Items ?? []) as Item[])
          (models as UsageSummary["models"][number][]).push({
            provider: String(item.provider),
            model: String(item.model),
            ...toAggregate(item),
          });
        start = page.LastEvaluatedKey;
      } while (start);
      return { total: toAggregate(total.Item), models, runs: num(total.Item?.runs) };
    },
  };
}
