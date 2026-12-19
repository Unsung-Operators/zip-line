import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { batchGetItems } from "../identity/dynamo-support.js";
import { createDynamoOrganizationStore } from "../identity/organization-store.dynamodb.js";
import type { SpaceCandidate, SpaceDirectoryStore } from "./space-directory-store.js";
import { pickOpenedSpace } from "./space-directory-store.js";
import { memberItemKeys } from "./space-membership-store.dynamodb.js";

/**
 * Key design. Reads and writes the items the membership and state stores already use, and adds
 * fields to them: the Space item (`pk = T#<space>#Space#<space>`, `sk = #`) gains `organizationId`,
 * `name`, `isDefault`, `createdByUserId`, `createdAt` (epoch ms) and, while it is being deleted,
 * `deletingAt`; the member item gains `organizationId` and `createdAt`. Every write is an UpdateItem
 * that sets a field only when it is absent (`if_not_exists`), so a repeat or a concurrent
 * provisioning converges and never overwrites `pausedAt` or a role. Access patterns:
 * - has any membership: one Query on `gsi1` (`U#<user>`, `Space#`), `Limit 1`;
 * - open a named Space: GetItem of the member item, then of the Space item, both consistent;
 * - open the best Space: Query on `gsi1`, BatchGetItem of the Space items, pick in memory;
 * - provision: create the organization (its slug claim makes it converge), then one UpdateItem
 *   each for the Space item and the member item.
 */
const spaceKey = (spaceId: string) => ({
  pk: tenantKey(spaceId, "Space", spaceId),
  sk: SELF_SORT_KEY,
});

function setIfAbsent(fields: Record<string, unknown>) {
  const names: Record<string, string> = {};
  const values: Record<string, unknown> = {};
  const sets = Object.entries(fields).map(([name, value], at) => {
    names[`#f${at}`] = name;
    values[`:f${at}`] = value;
    return `#f${at} = if_not_exists(#f${at}, :f${at})`;
  });
  return {
    UpdateExpression: `SET ${sets.join(", ")}`,
    ExpressionAttributeNames: names,
    ExpressionAttributeValues: values,
  };
}

export function createDynamoSpaceDirectoryStore(handle: DynamoHandle): SpaceDirectoryStore {
  const organizations = createDynamoOrganizationStore(handle);

  async function spaceIdsOf(userId: string, limit?: number): Promise<string[]> {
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
          ...(limit ? { Limit: limit } : {}),
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      for (const item of page.Items ?? []) found.push(String(item.gsi1sk).replace(/^Space#/, ""));
      start = page.LastEvaluatedKey;
    } while (start && (!limit || found.length < limit));
    return found;
  }

  const isPaused = (item: Record<string, unknown> | undefined) =>
    item?.pausedAt !== undefined && item.pausedAt !== null;

  return {
    async hasMembership(userId) {
      return (await spaceIdsOf(userId, 1)).length > 0;
    },

    async open({ userId, spaceId, organizationId }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      if (spaceId) {
        const { pk, sk } = memberItemKeys({ spaceId, userId });
        const member = await handle.doc.send(
          new GetCommand({ TableName: handle.table, Key: { pk, sk }, ConsistentRead: true }),
        );
        if (!member.Item) return undefined;
        const space = await handle.doc.send(
          new GetCommand({ TableName: handle.table, Key: spaceKey(spaceId), ConsistentRead: true }),
        );
        return { spaceId, paused: isPaused(space.Item) };
      }
      const ids = await spaceIdsOf(userId);
      const items = await batchGetItems(handle, ids.map(spaceKey));
      const candidates: SpaceCandidate[] = [];
      for (const item of items) {
        if (item.deletingAt !== undefined && item.deletingAt !== null) continue;
        if (organizationId && item.organizationId !== organizationId) continue;
        const id = ids.find((candidate) => spaceKey(candidate).pk === item.pk);
        if (!id) continue;
        candidates.push({
          spaceId: id,
          paused: isPaused(item),
          isDefault: item.isDefault === true,
          createdAt: Number(item.createdAt ?? 0),
        });
      }
      return pickOpenedSpace(candidates);
    },

    async provisionPersonal({ userId, spaceId, name, slug }) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      const created = await organizations.create({ id: spaceId, name, slug });
      const orgId = created?.id ?? (await organizations.getBySlug({ slug }))?.id;
      if (!orgId) throw new Error("The organization slug is taken but its organization is missing");
      const now = Date.now();
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: spaceKey(orgId),
          ...setIfAbsent({
            entity: "Space",
            organizationId: orgId,
            name,
            isDefault: true,
            createdByUserId: userId,
            createdAt: now,
            v: 0,
          }),
        }),
      );
      const member = memberItemKeys({ spaceId: orgId, userId });
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: { pk: member.pk, sk: member.sk },
          ...setIfAbsent({
            entity: "SpaceMember",
            userId,
            role: "owner",
            organizationId: orgId,
            createdAt: now,
            gsi1pk: member.gsi1pk,
            gsi1sk: member.gsi1sk,
            v: 0,
          }),
        }),
      );
      return { spaceId: orgId };
    },
  };
}
