import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type { AuditForwardingStore } from "./audit-forwarding-store.js";

/**
 * Key design. One item, `pk = SYS#AuditForwarding#<id>` (`default` in production), `sk = #`,
 * `entity = AuditForwarding`: the forwarder belongs to the deployment, not to a space. Attributes:
 * `lastCreatedAt` (epoch ms), `lastEventId`, `failures`, `nextAttemptAt` (epoch ms) and `v`; an
 * absent attribute is null. Access patterns:
 * - load: one strongly consistent GetItem; a missing item is the initial state.
 * - recordFailure / recordDelivered: one UpdateItem on the key (it creates the item), `v` bumped.
 * Nothing is queried or scanned.
 */
const ENTITY = "AuditForwarding";

const key = (id: string) => ({ pk: systemKey(ENTITY, id), sk: SELF_SORT_KEY });

export function createDynamoAuditForwardingStore(
  handle: DynamoHandle,
  id = "default",
): AuditForwardingStore {
  return {
    async load() {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: key(id), ConsistentRead: true }),
      );
      const item = result.Item;
      const date = (value: unknown) => (value === undefined ? null : new Date(Number(value)));
      return {
        lastCreatedAt: date(item?.lastCreatedAt),
        lastEventId: item?.lastEventId === undefined ? null : String(item.lastEventId),
        failures: item?.failures === undefined ? 0 : Number(item.failures),
        nextAttemptAt: date(item?.nextAttemptAt),
      };
    },
    async recordFailure({ failures, nextAttemptAt }) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: key(id),
          UpdateExpression:
            "SET entity = :entity, failures = :failures, nextAttemptAt = :next, v = if_not_exists(v, :zero) + :one",
          ExpressionAttributeValues: {
            ":entity": ENTITY,
            ":failures": failures,
            ":next": nextAttemptAt.getTime(),
            ":zero": 0,
            ":one": 1,
          },
        }),
      );
    },
    async recordDelivered(cursor) {
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: key(id),
          UpdateExpression:
            "SET entity = :entity, lastCreatedAt = :at, lastEventId = :event, failures = :zero, v = if_not_exists(v, :zero) + :one REMOVE nextAttemptAt",
          ExpressionAttributeValues: {
            ":entity": ENTITY,
            ":at": cursor.createdAt.getTime(),
            ":event": cursor.id,
            ":zero": 0,
            ":one": 1,
          },
        }),
      );
    },
  };
}
