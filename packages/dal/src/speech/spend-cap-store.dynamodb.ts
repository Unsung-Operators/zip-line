import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, systemKey } from "../dynamodb/keys.js";
import type { SpendCapStore } from "./spend-cap-store.js";
import { assertMicros, assertSpendKey } from "./spend-cap-store.js";

/**
 * Key design. One item per organization and period: `pk = SYS#SpendCap#<organizationId>`,
 * `sk = Period#<period>`, attribute `spent` (micros). `charge` is one UpdateItem,
 * `ADD spent :cost` with `ConditionExpression attribute_not_exists(spent) OR spent <= :room`
 * where `room = cap - cost`; DynamoDB evaluates the condition and the increment atomically, and
 * a ConditionalCheckFailedException means the organization is over its cap.
 */
export function createDynamoSpendCapStore(handle: DynamoHandle): SpendCapStore {
  const key = (organizationId: string, period: string) => ({
    pk: systemKey("SpendCap", organizationId),
    sk: childSortKey("Period", period),
  });
  return {
    async charge({ organizationId, period, costMicros, capMicros }) {
      assertSpendKey(organizationId, period);
      assertMicros(costMicros, "costMicros");
      assertMicros(capMicros, "capMicros");
      // A charge larger than the whole cap can never fit, even on a fresh period.
      if (costMicros > capMicros) return { allowed: false };
      const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
      try {
        const result = await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: key(organizationId, period),
            UpdateExpression: "ADD #spent :cost",
            ConditionExpression: "attribute_not_exists(#spent) OR #spent <= :room",
            ExpressionAttributeNames: { "#spent": "spent" },
            ExpressionAttributeValues: { ":cost": costMicros, ":room": capMicros - costMicros },
            ReturnValues: "UPDATED_NEW",
          }),
        );
        return { allowed: true, spentMicros: Number(result.Attributes?.spent) };
      } catch (error) {
        if ((error as { name?: string }).name === "ConditionalCheckFailedException") {
          return { allowed: false };
        }
        throw error;
      }
    },
    async spent(organizationId, period) {
      assertSpendKey(organizationId, period);
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({
          TableName: handle.table,
          Key: key(organizationId, period),
          ConsistentRead: true,
        }),
      );
      return Number(result.Item?.spent ?? 0);
    },
  };
}
