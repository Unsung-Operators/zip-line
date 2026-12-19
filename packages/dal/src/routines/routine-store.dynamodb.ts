import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, tenantKey } from "../dynamodb/keys.js";
import type {
  RoutinePatch,
  RoutineRecord,
  RoutineScope,
  RoutineStore,
  RoutineUpdateOptions,
} from "./routine-store.js";
import { routineFromNew } from "./routine-store.js";

/**
 * Key design. One partition per Space, `pk = T#<space>#Routines#all`, and one item per routine,
 * `sk = Routine#<id>`, `entity = Routine`, with every field of `RoutineRecord` as an attribute
 * (dates as epoch ms, JSON fields as native maps) and `v`. A Space has tens of routines, so the
 * partition is cheap to read whole. Access patterns:
 * - get, update, remove by id: GetItem, conditional UpdateItem and conditional DeleteItem on the key
 *   (a missing item fails the condition, so a wrong Space or id changes nothing);
 * - list a Space, a bot or a member's routines: one Query on the partition, filtered and sorted here;
 * - what is due, across Spaces: the sparse index `gsi1pk = RoutineDue`, `gsi1sk = <nextRunAt, 15
 *   digits>#<spaceId>#<id>`, present only while the routine is active and has a `nextRunAt`,
 *   rewritten with the item on every write. One Query ascending up to `now`. It is one logical
 *   partition, which is fine for the poller and the reconciler (a short, bounded read, no writes
 *   hit it concurrently beyond the routine rate); EventBridge Scheduler is the path at scale and
 *   does not read it;
 * - advance: conditional UpdateItem on `nextRunAt = :expected` and the version, which makes two
 *   schedulers firing one run (or a retry) advance it once.
 * Reads are strongly consistent except the index (eventually consistent, as every GSI): a routine
 * edited a moment ago may be listed due once more, which `advance` makes harmless.
 */
const ROUTINE = "Routine";
const TIME_WIDTH = 15;
const MAX_ATTEMPTS = 8;
const DATE_FIELDS = ["lastRunAt", "nextRunAt", "endsAt", "failurePausedAt"] as const;

type Item = Record<string, unknown>;

const conditionFailed = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";

const partition = (spaceId: string) => tenantKey(spaceId, "Routines", "all");
const sortKey = (id: string) => childSortKey(ROUTINE, id);

function dueKey(record: Pick<RoutineRecord, "active" | "nextRunAt" | "spaceId" | "id">) {
  if (!record.active || !record.nextRunAt) return {};
  return {
    gsi1pk: "RoutineDue",
    gsi1sk: `${String(record.nextRunAt.getTime()).padStart(TIME_WIDTH, "0")}#${record.spaceId}#${record.id}`,
  };
}

/** The item for a record: dates as epoch ms, undefined dropped by the client. */
function toItem(record: RoutineRecord, v: number): Item {
  const item: Item = {
    ...record,
    pk: partition(record.spaceId),
    sk: sortKey(record.id),
    ...dueKey(record),
    entity: "Routine",
    v,
    createdAt: record.createdAt.getTime(),
    updatedAt: record.updatedAt.getTime(),
  };
  for (const field of DATE_FIELDS) item[field] = record[field]?.getTime() ?? null;
  return item;
}

function toRecord(item: Item): RoutineRecord {
  const date = (value: unknown) =>
    value === null || value === undefined ? null : new Date(Number(value));
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    botId: String(item.botId),
    userId: String(item.userId),
    threadId: (item.threadId as string | null) ?? null,
    name: String(item.name),
    prompt: String(item.prompt),
    crons: [...((item.crons as string[] | undefined) ?? [])],
    timezone: String(item.timezone),
    active: Boolean(item.active),
    notify: Boolean(item.notify),
    inChat: Boolean(item.inChat),
    historyControls: item.historyControls ?? null,
    threadMode: item.threadMode as RoutineRecord["threadMode"],
    rememberItems: Boolean(item.rememberItems),
    computerPromptHash: (item.computerPromptHash as string | null) ?? null,
    webhookEnabled: Boolean(item.webhookEnabled),
    githubEnabled: Boolean(item.githubEnabled),
    messageProvider: (item.messageProvider as string | null) ?? null,
    emailSenders: (item.emailSenders as string | null) ?? null,
    eventFilters: item.eventFilters ?? {},
    modelProvider: (item.modelProvider as string | null) ?? null,
    modelId: (item.modelId as string | null) ?? null,
    thinkingLevel: (item.thinkingLevel as string | null) ?? null,
    watch: item.watch ?? null,
    watchState: item.watchState ?? null,
    lastRunAt: date(item.lastRunAt),
    nextRunAt: date(item.nextRunAt),
    endsAt: date(item.endsAt),
    accountFailures: Number(item.accountFailures ?? 0),
    failurePausedAt: date(item.failurePausedAt),
    failurePaused: Boolean(item.failurePaused),
    resumeOnRestore: Boolean(item.resumeOnRestore),
    memberUserId: (item.memberUserId as string | null) ?? null,
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

/** Which of these Spaces an operator has paused; the routine items do not carry that state. */
type PausedSpaces = (spaceIds: readonly string[]) => Promise<ReadonlySet<string>>;

const dueKeyOf = (item: Item) => ({
  pk: item.pk,
  sk: item.sk,
  gsi1pk: item.gsi1pk,
  gsi1sk: item.gsi1sk,
});

const encodeCursor = (item: Item) =>
  Buffer.from(JSON.stringify(dueKeyOf(item))).toString("base64url");

function decodeCursor(cursor: string): Record<string, unknown> {
  try {
    const key = JSON.parse(Buffer.from(cursor, "base64url").toString()) as Record<string, unknown>;
    if (key && ["pk", "sk", "gsi1pk", "gsi1sk"].every((name) => typeof key[name] === "string")) {
      return key;
    }
  } catch {
    // falls through to the error below
  }
  throw new Error("Invalid routine due cursor.");
}

const sameValue = (a: unknown, b: unknown) =>
  a instanceof Date && b instanceof Date ? a.getTime() === b.getTime() : a === b;

/** Whether the routine still matches every field of a write's `expect`. */
function holds(record: RoutineRecord, expect: RoutineUpdateOptions["expect"]): boolean {
  if (!expect) return true;
  return (Object.keys(expect) as Array<keyof typeof expect>).every(
    (key) => expect[key] === undefined || sameValue(record[key], expect[key]),
  );
}

export function createDynamoRoutineStore(
  handle: DynamoHandle,
  options: { readonly pausedSpaces?: PausedSpaces } = {},
): RoutineStore {
  async function read(spaceId: string, id: string): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({
        TableName: handle.table,
        Key: { pk: partition(spaceId), sk: sortKey(id) },
        ConsistentRead: true,
      }),
    );
    return result.Item;
  }

  /** Replaces the item, only while it is still at the version that was read. */
  async function write(item: Item, seen: number): Promise<boolean> {
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: item,
          ConditionExpression: "v = :seen",
          ExpressionAttributeValues: { ":seen": seen },
        }),
      );
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }

  return {
    async get(spaceId, id) {
      const item = await read(spaceId, id);
      return item ? toRecord(item) : undefined;
    },

    async list(scope: RoutineScope) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const found: RoutineRecord[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk AND begins_with(sk, :routine)",
            ExpressionAttributeValues: {
              ":pk": partition(scope.spaceId),
              ":routine": `${ROUTINE}#`,
            },
            ConsistentRead: true,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        found.push(...((page.Items ?? []) as Item[]).map(toRecord));
        start = page.LastEvaluatedKey;
      } while (start);
      return found
        .filter(
          (r) =>
            (scope.botId === undefined || r.botId === scope.botId) &&
            (scope.memberUserId === undefined || r.memberUserId === scope.memberUserId),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    },

    async create(input) {
      const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
      const record = routineFromNew(input, randomUUID().replaceAll("-", ""), new Date());
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: toItem(record, 0),
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
      return record;
    },

    async update(spaceId, id, patch: RoutinePatch, options: RoutineUpdateOptions = {}) {
      // No transaction lock here: the write is one item, conditioned on the version that was read.
      // What `requireActiveBot` guards lives in another entity; callers check the bot first.
      let guarded = false;
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const existing = await read(spaceId, id);
        if (!existing) return undefined;
        const current = toRecord(existing);
        if (!holds(current, options.expect)) return undefined;
        if (!guarded) {
          await options.beforeWrite?.();
          guarded = true;
        }
        const now = new Date(Math.max(Date.now(), current.updatedAt.getTime()));
        const next: RoutineRecord = {
          ...current,
          ...(options.resetComputerPromptHash ? { computerPromptHash: null } : {}),
          ...patch,
          updatedAt: now,
        };
        if (await write(toItem(next, Number(existing.v) + 1), Number(existing.v))) return next;
      }
      throw new Error(`Routine ${id} kept changing; gave up updating it.`);
    },

    async remove(spaceId, id) {
      const { DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        const result = await handle.doc.send(
          new DeleteCommand({
            TableName: handle.table,
            Key: { pk: partition(spaceId), sk: sortKey(id) },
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

    async listDue(query) {
      if (query.limit <= 0) return { items: [] };
      if (query.excludePausedSpaces && !options.pausedSpaces) {
        throw new Error("Excluding paused Spaces needs a paused-Space loader on this store.");
      }
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const until = query.now.getTime() + (query.lookahead ?? 0);
      let start = query.cursor ? decodeCursor(query.cursor) : undefined;
      const items: Item[] = [];
      let more = true;
      // Paused Spaces are filtered after the query, so keep reading until the page is full.
      while (more && items.length < query.limit) {
        const want = query.limit - items.length;
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :pk AND gsi1sk <= :until",
            ExpressionAttributeValues: {
              ":pk": "RoutineDue",
              ":until": `${String(until).padStart(TIME_WIDTH, "0")}#\uffff`,
            },
            Limit: want,
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        let found = (page.Items ?? []) as Item[];
        if (query.excludePausedSpaces && options.pausedSpaces && found.length > 0) {
          const spaces = [...new Set(found.map((item) => String(item.spaceId)))];
          const paused = await options.pausedSpaces(spaces);
          found = found.filter((item) => !paused.has(String(item.spaceId)));
        }
        items.push(...found);
        start = page.LastEvaluatedKey;
        more = start !== undefined;
      }
      const last = items.at(-1);
      return {
        items: items.map(toRecord),
        // The scan went on past a full page: resume right after its last routine.
        ...(more && last ? { nextCursor: encodeCursor(last) } : {}),
      };
    },

    async advance(spaceId, id, step) {
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const existing = await read(spaceId, id);
        if (!existing) return false;
        const current = toRecord(existing);
        if (current.nextRunAt?.getTime() !== step.expectedNextRunAt.getTime()) return false;
        const next: RoutineRecord = {
          ...current,
          nextRunAt: step.nextRunAt,
          lastRunAt: step.lastRunAt,
          updatedAt: new Date(Math.max(Date.now(), current.updatedAt.getTime())),
        };
        // A concurrent write bumps the version; read again, and a lost race ends at the nextRunAt check.
        if (await write(toItem(next, Number(existing.v) + 1), Number(existing.v))) return true;
      }
      throw new Error(`Routine ${id} kept changing; gave up advancing it.`);
    },
  };
}
