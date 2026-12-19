import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { SpaceStateStore } from "./space-state-store.js";

/**
 * Key design. The Space's own item, `pk = T#<space>#Space#<space>`, `sk = #` (the same partition
 * as its members), `entity = Space`, with `pausedAt` (epoch ms) present only while paused, and `v`.
 * Access patterns:
 * - which of these Spaces are paused: BatchGetItem on the Space items in chunks of 100, strongly
 *   consistent, reading only `pausedAt` (a Space with no item is not paused);
 * - pause or resume: UpdateItem that sets or removes `pausedAt` and bumps `v`; pausing keeps the
 *   first pause time.
 */
const BATCH_GET_LIMIT = 100;

const spaceKey = (spaceId: string) => ({
  pk: tenantKey(spaceId, "Space", spaceId),
  sk: SELF_SORT_KEY,
});

export function createDynamoSpaceStateStore(handle: DynamoHandle): SpaceStateStore {
  return {
    async pausedSpaces(spaceIds) {
      const unique = [...new Set(spaceIds)];
      const paused = new Set<string>();
      if (unique.length === 0) return paused;
      const { BatchGetCommand } = await import("@aws-sdk/lib-dynamodb");
      const bySpace = new Map(unique.map((id) => [spaceKey(id).pk, id]));
      for (let from = 0; from < unique.length; from += BATCH_GET_LIMIT) {
        let pending: Record<string, unknown>[] = unique
          .slice(from, from + BATCH_GET_LIMIT)
          .map(spaceKey);
        while (pending.length > 0) {
          const result = await handle.doc.send(
            new BatchGetCommand({
              RequestItems: {
                [handle.table]: {
                  Keys: pending,
                  ConsistentRead: true,
                  ProjectionExpression: "pk, pausedAt",
                },
              },
            }),
          );
          for (const item of result.Responses?.[handle.table] ?? []) {
            const id = bySpace.get(String(item.pk));
            if (id && item.pausedAt !== undefined && item.pausedAt !== null) paused.add(id);
          }
          pending = (result.UnprocessedKeys?.[handle.table]?.Keys ?? []) as Record<
            string,
            unknown
          >[];
        }
      }
      return paused;
    },

    async setPaused(spaceId, paused) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: spaceKey(spaceId),
          UpdateExpression: paused
            ? "SET #entity = :entity, pausedAt = if_not_exists(pausedAt, :now), v = if_not_exists(v, :zero) + :one"
            : "SET #entity = :entity, v = if_not_exists(v, :zero) + :one REMOVE pausedAt",
          ExpressionAttributeNames: { "#entity": "entity" },
          ExpressionAttributeValues: {
            ":entity": "Space",
            ":zero": 0,
            ":one": 1,
            ...(paused ? { ":now": Date.now() } : {}),
          },
        }),
      );
    },
  };
}
