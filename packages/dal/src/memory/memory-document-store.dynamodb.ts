import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { tenantKey } from "../dynamodb/keys.js";
import type {
  MemoryDocumentFilter,
  MemoryDocumentRecord,
  MemoryDocumentScope,
  MemoryDocumentStore,
  MemoryDocumentTarget,
  MemoryRevisionRecord,
} from "./memory-document-store.js";

/**
 * Key design. A space's documents share one partition and its revisions have one partition each:
 * - document item: `pk = T#<space>#Memory#docs`, `sk = D#<scope>#<botId or ->#<memberUserId or ->#<path>`,
 *   `entity = MemoryDocument`, with the record's fields (dates in epoch ms, absent optional fields
 *   omitted) and `v` (bumped on every save). The sort key is the document's identity, the same
 *   as Postgres' unique key (space, scope, bot, path; plus the member for member documents), so
 *   two saves of one path always address one item. The path is last, so it may contain `#`.
 * - revision item: `pk = T#<space>#MemoryRev#<documentId>`, `sk = R#<revision, 10 digits>`,
 *   `entity = MemoryRevision`.
 * The space is in every key, so a document id from another space addresses an empty partition.
 * Access patterns:
 * - list: one strongly consistent Query on the document partition. A scope narrows it with
 *   `begins_with(sk, D#<scope>#)`, and a scope with a bot with `D#<scope>#<botId>#`. Without a
 *   scope every `bot` and `user` document of the space is read (what the search needs); a bot
 *   filter without a scope, and a path filter that does not pin the item, apply in the
 *   application. A pinned item (scope, bot, member and path all known) is one GetItem. The
 *   result is sorted in the application, newest update first, then by path;
 * - commit: read the item, then one TransactWriteItems that writes the document under a
 *   condition (`attribute_not_exists` for a new document, `revision = :seen` for an existing one)
 *   and puts the revision item. A competing save cancels the transaction; the save then reads again,
 *   so a caller's `expectedRevision` is judged against the live one and an unconditional save
 *   still takes the next number;
 * - remove: the revision items go first (transactions of up to 100), the document item last, so
 *   a failed removal never leaves a document without its history;
 * - listRevisions: one Query on the revision partition, oldest first.
 * Limits: a document, with its attributes, is at most 400 KB, so its content must fit; larger
 * content needs the object store (not in this part). The `lockedBotCheckUserId` check reads the
 * bot row, which stays in Postgres for now, so this backend does not enforce it. A space's
 * documents live in one partition: fine for memory-sized data (a few hundred small documents),
 * and a split by bot is possible later because every access pattern already names the scope.
 */
const REVISION_PAD = 10;
const TRANSACTION_LIMIT = 100;
const SAVE_ATTEMPTS = 5;
const NONE = "-";

type Item = Record<string, unknown>;

const docPartition = (spaceId: string) => tenantKey(spaceId, "Memory", "docs");
const revisionPartition = (spaceId: string, documentId: string) =>
  tenantKey(spaceId, "MemoryRev", documentId);

const scopePrefix = (scope: MemoryDocumentScope) => `D#${scope}#`;

function docSort(target: Pick<MemoryDocumentTarget, "scope" | "botId" | "memberUserId" | "path">) {
  return `${scopePrefix(target.scope)}${target.botId ?? NONE}#${target.memberUserId ?? NONE}#${target.path}`;
}

const revisionSort = (revision: number) => `R#${String(revision).padStart(REVISION_PAD, "0")}`;

const orNull = (value: unknown): string | null =>
  value === undefined || value === null ? null : String(value);

function toDocument(item: Item): MemoryDocumentRecord {
  return {
    id: String(item.id),
    spaceId: String(item.spaceId),
    scope: String(item.scope) as MemoryDocumentScope,
    botId: orNull(item.botId),
    memberUserId: orNull(item.memberUserId),
    userId: orNull(item.userId),
    path: String(item.path),
    content: String(item.content),
    revision: Number(item.revision),
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

function toRevision(item: Item): MemoryRevisionRecord {
  return {
    documentId: String(item.documentId),
    revision: Number(item.revision),
    content: String(item.content),
    sourceRunId: orNull(item.sourceRunId),
    sourceThreadId: orNull(item.sourceThreadId),
    createdAt: new Date(Number(item.createdAt)),
  };
}

const isCancelled = (error: unknown) =>
  (error as { name?: string }).name === "TransactionCanceledException";

function checkTarget(target: MemoryDocumentTarget) {
  if (target.scope === "member" && (!target.botId || !target.memberUserId)) {
    throw new Error("Member memory needs its bot and its member");
  }
}

export function createDynamoMemoryDocumentStore(handle: DynamoHandle): MemoryDocumentStore {
  async function getItem(Key: { pk: string; sk: string }): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key, ConsistentRead: true }),
    );
    return result.Item;
  }

  async function transact(items: unknown[]) {
    const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
    await handle.doc.send(new TransactWriteCommand({ TransactItems: items as never[] }));
  }

  async function queryAll(pk: string, prefix: string, forward = true): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: Item[] = [];
    let from: Record<string, unknown> | undefined;
    do {
      const result = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :prefix)",
          ExpressionAttributeValues: { ":pk": pk, ":prefix": prefix },
          ScanIndexForward: forward,
          ConsistentRead: true,
          ExclusiveStartKey: from,
        }),
      );
      found.push(...(result.Items ?? []));
      from = result.LastEvaluatedKey;
    } while (from);
    return found;
  }

  async function revisionKeys(spaceId: string, documentId: string) {
    const items = await queryAll(revisionPartition(spaceId, documentId), "R#");
    return items.map((item) => ({ pk: String(item.pk), sk: String(item.sk) }));
  }

  return {
    async list(spaceId, filter: MemoryDocumentFilter = {}) {
      const pk = docPartition(spaceId);
      let items: Item[];
      if (filter.scope === "member") {
        checkTarget({ spaceId, scope: "member", path: "", ...filter });
        const prefix = `${scopePrefix("member")}${filter.botId}#${filter.memberUserId}#`;
        if (filter.path) {
          const item = await getItem({ pk, sk: `${prefix}${filter.path}` });
          items = item ? [item] : [];
        } else {
          items = await queryAll(pk, prefix);
        }
      } else if (filter.scope) {
        const prefix = `${scopePrefix(filter.scope)}${filter.botId ? `${filter.botId}#` : ""}`;
        items = await queryAll(pk, prefix);
      } else {
        // Every `bot` and `user` document: member documents are only reached with their scope.
        items = [
          ...(await queryAll(pk, scopePrefix("bot"))),
          ...(await queryAll(pk, scopePrefix("user"))),
        ];
      }
      return items
        .map(toDocument)
        .filter(
          (doc) =>
            (!filter.botId || doc.botId === filter.botId) &&
            (!filter.path || doc.path === filter.path),
        )
        .sort(
          (a, b) => b.updatedAt.getTime() - a.updatedAt.getTime() || (a.path < b.path ? -1 : 1),
        );
    },
    async commit(input) {
      checkTarget(input);
      const pk = docPartition(input.spaceId);
      const sk = docSort(input);
      for (let attempt = 1; ; attempt += 1) {
        const seen = await getItem({ pk, sk });
        const live = seen ? Number(seen.revision) : 0;
        if (input.expectedRevision !== undefined && live !== input.expectedRevision) {
          return undefined;
        }
        const now = Math.max(Date.now(), seen ? Number(seen.updatedAt) + 1 : 0);
        const revision = live + 1;
        const id = seen ? String(seen.id) : randomUUID().replaceAll("-", "");
        const item: Item = {
          pk,
          sk,
          entity: "MemoryDocument",
          v: seen ? Number(seen.v ?? 0) + 1 : 0,
          id,
          spaceId: input.spaceId,
          scope: input.scope,
          path: input.path,
          content: input.content,
          revision,
          createdAt: seen ? Number(seen.createdAt) : now,
          updatedAt: now,
          ...(input.botId ? { botId: input.botId } : {}),
          ...(input.scope === "member"
            ? { memberUserId: input.memberUserId }
            : { userId: seen ? (seen.userId ?? input.userId) : input.userId }),
        };
        const revisionItem: Item = {
          pk: revisionPartition(input.spaceId, id),
          sk: revisionSort(revision),
          entity: "MemoryRevision",
          v: 0,
          documentId: id,
          revision,
          content: input.content,
          createdAt: now,
          ...(input.sourceRunId ? { sourceRunId: input.sourceRunId } : {}),
          ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
        };
        try {
          await transact([
            seen
              ? {
                  Put: {
                    TableName: handle.table,
                    Item: item,
                    ConditionExpression: "revision = :seen",
                    ExpressionAttributeValues: { ":seen": live },
                  },
                }
              : {
                  Put: {
                    TableName: handle.table,
                    Item: item,
                    ConditionExpression: "attribute_not_exists(pk)",
                  },
                },
            {
              Put: {
                TableName: handle.table,
                Item: revisionItem,
                ConditionExpression: "attribute_not_exists(pk)",
              },
            },
          ]);
          return toDocument(item);
        } catch (error) {
          // Someone saved first: read again and judge the save against what is live now.
          if (!isCancelled(error) || attempt >= SAVE_ATTEMPTS) throw error;
        }
      }
    },
    async remove(input) {
      checkTarget(input);
      const pk = docPartition(input.spaceId);
      const item = await getItem({ pk, sk: docSort(input) });
      if (!item || (input.id && item.id !== input.id)) return false;
      const keys = await revisionKeys(input.spaceId, String(item.id));
      for (let from = 0; from < keys.length; from += TRANSACTION_LIMIT) {
        await transact(
          keys.slice(from, from + TRANSACTION_LIMIT).map((Key) => ({
            Delete: { TableName: handle.table, Key },
          })),
        );
      }
      try {
        await transact([
          {
            Delete: {
              TableName: handle.table,
              Key: { pk, sk: String(item.sk) },
              ConditionExpression: "attribute_exists(pk)",
            },
          },
        ]);
      } catch (error) {
        if (isCancelled(error)) return false;
        throw error;
      }
      return true;
    },
    async listRevisions(spaceId, document) {
      const items = await queryAll(revisionPartition(spaceId, document.id), "R#");
      return items.map(toRevision);
    },
  };
}
