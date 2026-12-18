import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import { batchGetItems, firstItemRejected, text, updateItem } from "./dynamo-support.js";
import type { OrganizationRecord, OrganizationStore } from "./organization-store.js";

/**
 * Key design. An organization is one item keyed by its id: `pk = SYS#Organization#<id>`,
 * `sk = #`, `entity = Organization`, with `id`, `name`, `slug`, `logo`, `metadata`,
 * `allowedDomains` (a list), `createdAt` (epoch ms) and `v`. The slug is claimed by a second item,
 * `pk = SYS#OrganizationSlug#<encoded slug>`, `sk = #`, holding `organizationId`. Access patterns:
 * - create: one TransactWriteItems, claim first, both `attribute_not_exists(pk)`; a failed claim
 *   means the slug is taken and nothing is written;
 * - get / listByIds: strongly consistent GetItem / BatchGetItem;
 * - by slug: GetItem of the claim, then of the organization;
 * - update: one UpdateItem conditioned on the item existing. The slug never changes, so the
 *   claim never needs rewriting.
 * Members, invitations and billing are other areas' items and are not touched here.
 */
const ENTITY = "Organization";
const SLUG_ENTITY = "OrganizationSlug";

const itemKey = (id: string) => ({ pk: systemKey(ENTITY, id), sk: SELF_SORT_KEY });
const slugKey = (slug: string) => ({
  pk: systemKey(SLUG_ENTITY, encodeURIComponent(slug)),
  sk: SELF_SORT_KEY,
});

function toRecord(item: Record<string, unknown>): OrganizationRecord {
  return {
    id: String(item.id),
    name: String(item.name),
    slug: String(item.slug),
    logo: text(item.logo),
    metadata: text(item.metadata),
    allowedDomains: Array.isArray(item.allowedDomains) ? item.allowedDomains.map(String) : [],
    createdAt: new Date(Number(item.createdAt)),
  };
}

export function createDynamoOrganizationStore(handle: DynamoHandle): OrganizationStore {
  async function getById(id: string) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: itemKey(id), ConsistentRead: true }),
    );
    return result.Item ? toRecord(result.Item) : null;
  }

  return {
    async create({ id: given, createdAt, allowedDomains, ...fields }) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const id = given ?? randomUUID();
      const defined = Object.fromEntries(
        Object.entries(fields).filter(([, value]) => value !== undefined),
      );
      const item = {
        ...itemKey(id),
        entity: ENTITY,
        v: 0,
        logo: null,
        metadata: null,
        ...defined,
        allowedDomains: [...(allowedDomains ?? [])],
        id,
        createdAt: (createdAt ?? new Date()).getTime(),
      };
      const absent = "attribute_not_exists(pk)";
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              {
                Put: {
                  TableName: handle.table,
                  Item: {
                    ...slugKey(fields.slug),
                    entity: SLUG_ENTITY,
                    v: 0,
                    organizationId: id,
                  },
                  ConditionExpression: absent,
                },
              },
              { Put: { TableName: handle.table, Item: item, ConditionExpression: absent } },
            ],
          }),
        );
      } catch (error) {
        if (firstItemRejected(error)) return null;
        throw error;
      }
      return toRecord(item);
    },

    get: ({ id }) => getById(id),

    async getBySlug({ slug }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const claim = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: slugKey(slug), ConsistentRead: true }),
      );
      return claim.Item ? getById(String(claim.Item.organizationId)) : null;
    },

    async listByIds({ ids }) {
      const items = await batchGetItems(handle, [...new Set(ids)].map(itemKey));
      return items.map(toRecord);
    },

    async update({ id, changes }) {
      const { allowedDomains, ...rest } = changes;
      const item = await updateItem(handle, itemKey(id), {
        ...rest,
        allowedDomains: allowedDomains === undefined ? undefined : [...allowedDomains],
      });
      return item ? toRecord(item) : null;
    },
  };
}
