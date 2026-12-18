import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type { AccountRecord, AccountStore } from "./account-store.js";
import {
  batchGetItems,
  conditionFailed,
  fromMs,
  queryPrefix,
  text,
  toMs,
  updateItem,
} from "./dynamo-support.js";

/**
 * Key design. An account is one item keyed by its id: `pk = SYS#Account#<id>`, `sk = #`,
 * `entity = Account`, with `id`, `userId`, `accountId`, `providerId`, the token and password
 * attributes, `createdAt` and `updatedAt` (epoch ms, token expiries too) and `v`. One small
 * pointer per account lists a user's accounts: `pk = SYS#AccountUser#<userId>`,
 * `sk = Account#<id>`. Access patterns:
 * - create: one TransactWriteItems of the pointer and the item, each `attribute_not_exists(pk)`;
 * - get: strongly consistent GetItem; the item's `userId` must be the caller's;
 * - list for a user: Query `begins_with(sk, "Account#")` on the user partition, then BatchGet;
 * - update: one UpdateItem conditioned on the item existing and `userId` matching;
 * - remove: one transaction deleting item and pointer, conditioned on `userId`.
 * There is no lookup by provider and provider account id: Postgres has no unique constraint on
 * them either, and callers that need one still use Prisma.
 */
const ENTITY = "Account";
const USER_ENTITY = "AccountUser";

const itemKey = (id: string) => ({ pk: systemKey(ENTITY, id), sk: SELF_SORT_KEY });
const pointerKey = (userId: string, id: string) => ({
  pk: systemKey(USER_ENTITY, userId),
  sk: childSortKey("Account", id),
});

function toRecord(item: Record<string, unknown>): AccountRecord {
  return {
    id: String(item.id),
    userId: String(item.userId),
    accountId: String(item.accountId),
    providerId: String(item.providerId),
    accessToken: text(item.accessToken),
    refreshToken: text(item.refreshToken),
    idToken: text(item.idToken),
    accessTokenExpiresAt: fromMs(item.accessTokenExpiresAt),
    refreshTokenExpiresAt: fromMs(item.refreshTokenExpiresAt),
    scope: text(item.scope),
    password: text(item.password),
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

const dates = (fields: Record<string, unknown>) => ({
  ...fields,
  accessTokenExpiresAt: toMs(fields.accessTokenExpiresAt as Date | null | undefined),
  refreshTokenExpiresAt: toMs(fields.refreshTokenExpiresAt as Date | null | undefined),
});

export function createDynamoAccountStore(handle: DynamoHandle): AccountStore {
  return {
    async create({ id: given, ...fields }) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const id = given ?? randomUUID();
      const now = Date.now();
      const defined = Object.fromEntries(
        Object.entries(dates(fields)).filter(([, value]) => value !== undefined),
      );
      const item: Record<string, unknown> = {
        ...itemKey(id),
        entity: ENTITY,
        v: 0,
        accessToken: null,
        refreshToken: null,
        idToken: null,
        accessTokenExpiresAt: null,
        refreshTokenExpiresAt: null,
        scope: null,
        password: null,
        ...defined,
        id,
        createdAt: now,
        updatedAt: now,
      };
      const absent = "attribute_not_exists(pk)";
      await handle.doc.send(
        new TransactWriteCommand({
          TransactItems: [
            {
              Put: {
                TableName: handle.table,
                Item: {
                  ...pointerKey(String(item.userId), id),
                  entity: USER_ENTITY,
                  v: 0,
                  accountId: id,
                },
                ConditionExpression: absent,
              },
            },
            { Put: { TableName: handle.table, Item: item, ConditionExpression: absent } },
          ],
        }),
      );
      return toRecord(item);
    },

    async get({ userId, id }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: itemKey(id), ConsistentRead: true }),
      );
      return result.Item && result.Item.userId === userId ? toRecord(result.Item) : null;
    },

    async listForUser({ userId }) {
      const pointers = await queryPrefix(
        handle,
        systemKey(USER_ENTITY, userId),
        childSortKey("Account", ""),
      );
      const items = await batchGetItems(
        handle,
        pointers.map((pointer) => itemKey(String(pointer.accountId))),
      );
      return items.map(toRecord).sort((a, b) => a.id.localeCompare(b.id));
    },

    async update({ userId, id, changes }) {
      const item = await updateItem(handle, itemKey(id), dates(changes), {
        guards: { userId },
        touch: true,
      });
      return item ? toRecord(item) : null;
    },

    async remove({ userId, id }) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Delete: {
                  TableName: handle.table,
                  Key: itemKey(id),
                  ConditionExpression: "attribute_exists(pk) AND userId = :user",
                  ExpressionAttributeValues: { ":user": userId },
                },
              },
              { Delete: { TableName: handle.table, Key: pointerKey(userId, id) } },
            ],
          }),
        );
        return true;
      } catch (error) {
        const failure = error as { name?: string };
        if (conditionFailed(error) || failure.name === "TransactionCanceledException") return false;
        throw error;
      }
    },
  };
}
