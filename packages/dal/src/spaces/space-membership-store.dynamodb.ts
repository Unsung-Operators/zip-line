import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, tenantKey } from "../dynamodb/keys.js";
import type { SpaceMembership, SpaceMembershipStore } from "./space-membership-store.js";

/**
 * Key design. A space's members live in the space's own partition:
 * `pk = T#<space>#Space#<spaceId>`, `sk = Member#<userId>`, with `role`, `entity = SpaceMember`
 * and `v`. The space item itself is `sk = #` in the same partition. Access patterns:
 * - is this user a member, and as what: GetItem on the key (strongly consistent, as an
 *   authorization check must be);
 * - list the members, or whether there are two or more: one Query on the partition with
 *   `begins_with(sk, "Member#")` (`Limit 2` for the shared check);
 * - the spaces a user belongs to (written now so it needs no backfill, read by a later part):
 *   `gsi1pk = U#<userId>`, `gsi1sk = Space#<spaceId>` on the same item.
 * The tenant prefix is part of every key, so a query for one space cannot return another's.
 */
const MEMBER = "Member";

export function memberItemKeys(ref: { spaceId: string; userId: string }) {
  return {
    pk: tenantKey(ref.spaceId, "Space", ref.spaceId),
    sk: childSortKey(MEMBER, ref.userId),
    gsi1pk: `U#${ref.userId}`,
    gsi1sk: `Space#${ref.spaceId}`,
  };
}

function membership(item: Record<string, unknown>): SpaceMembership {
  return { userId: String(item.userId), role: String(item.role) };
}

export function createDynamoSpaceMembershipStore(handle: DynamoHandle): SpaceMembershipStore {
  async function members(spaceId: string, limit?: number): Promise<SpaceMembership[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: SpaceMembership[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :member)",
          ExpressionAttributeValues: {
            ":pk": tenantKey(spaceId, "Space", spaceId),
            ":member": `${MEMBER}#`,
          },
          ConsistentRead: true,
          ...(limit ? { Limit: limit - found.length } : {}),
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      for (const item of page.Items ?? []) found.push(membership(item));
      start = page.LastEvaluatedKey;
    } while (start && (!limit || found.length < limit));
    return found;
  }

  return {
    async get(ref) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const { pk, sk } = memberItemKeys(ref);
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: { pk, sk }, ConsistentRead: true }),
      );
      return result.Item ? membership(result.Item) : undefined;
    },
    async isShared(spaceId) {
      return (await members(spaceId, 2)).length > 1;
    },
    list: (spaceId) => members(spaceId),
    async spacesOf(userId) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      const found: string[] = [];
      let start: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :user AND begins_with(gsi1sk, :space)",
            ExpressionAttributeValues: { ":user": `U#${userId}`, ":space": "Space#" },
            ...(start ? { ExclusiveStartKey: start } : {}),
          }),
        );
        for (const item of page.Items ?? []) found.push(String(item.gsi1sk).replace(/^Space#/, ""));
        start = page.LastEvaluatedKey;
      } while (start);
      return found;
    },
  };
}
