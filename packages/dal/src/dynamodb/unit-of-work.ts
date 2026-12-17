import type { TransactWriteCommandInput } from "@aws-sdk/lib-dynamodb";
import type { UnitOfWork } from "../types.js";
import { UnitOfWorkTooLargeError } from "../types.js";
import type { DynamoHandle } from "./client.js";
import { DYNAMO_TRANSACTION_ITEM_LIMIT } from "./keys.js";

type TransactItem = NonNullable<TransactWriteCommandInput["TransactItems"]>[number];

/** Collects writes during a unit of work; they are sent together as one TransactWriteItems. */
export class DynamoWriteSet {
  readonly items: TransactItem[] = [];
  constructor(readonly table: string) {}
  put(
    item: Record<string, unknown>,
    condition?: {
      expression: string;
      names?: Record<string, string>;
      values?: Record<string, unknown>;
    },
  ) {
    this.items.push({
      Put: {
        TableName: this.table,
        Item: item,
        ConditionExpression: condition?.expression,
        ExpressionAttributeNames: condition?.names,
        ExpressionAttributeValues: condition?.values,
      },
    });
  }
  update(
    key: Record<string, unknown>,
    update: {
      expression: string;
      condition?: string;
      names?: Record<string, string>;
      values?: Record<string, unknown>;
    },
  ) {
    this.items.push({
      Update: {
        TableName: this.table,
        Key: key,
        UpdateExpression: update.expression,
        ConditionExpression: update.condition,
        ExpressionAttributeNames: update.names,
        ExpressionAttributeValues: update.values,
      },
    });
  }
  delete(
    key: Record<string, unknown>,
    condition?: {
      expression: string;
      names?: Record<string, string>;
      values?: Record<string, unknown>;
    },
  ) {
    this.items.push({
      Delete: {
        TableName: this.table,
        Key: key,
        ConditionExpression: condition?.expression,
        ExpressionAttributeNames: condition?.names,
        ExpressionAttributeValues: condition?.values,
      },
    });
  }
  /** Asserts a condition on an item without writing it. */
  check(
    key: Record<string, unknown>,
    condition: {
      expression: string;
      names?: Record<string, string>;
      values?: Record<string, unknown>;
    },
  ) {
    this.items.push({
      ConditionCheck: {
        TableName: this.table,
        Key: key,
        ConditionExpression: condition.expression,
        ExpressionAttributeNames: condition.names,
        ExpressionAttributeValues: condition.values,
      },
    });
  }
}

/**
 * The work reads freely and records its writes on the set; nothing is written unless `work`
 * returns, and then all the writes land atomically or none do. More than 100 writes throws
 * `UnitOfWorkTooLargeError` before anything is sent.
 */
export function createDynamoUnitOfWork(handle: DynamoHandle): UnitOfWork<DynamoWriteSet> {
  return {
    async run(work) {
      const writes = new DynamoWriteSet(handle.table);
      const result = await work(writes);
      if (writes.items.length === 0) return result;
      if (writes.items.length > DYNAMO_TRANSACTION_ITEM_LIMIT) {
        throw new UnitOfWorkTooLargeError(writes.items.length, DYNAMO_TRANSACTION_ITEM_LIMIT);
      }
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      await handle.doc.send(new TransactWriteCommand({ TransactItems: writes.items }));
      return result;
    },
  };
}
