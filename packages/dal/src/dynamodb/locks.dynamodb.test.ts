import { describe } from "vitest";
import { describeLocksContract } from "../contract/locks-contract.js";
import { SELF_SORT_KEY, systemKey } from "./keys.js";
import { createDynamoLocks } from "./locks.js";
import { createTestHandle, dynamoTestEndpoint } from "./test-support.js";

describeLocksContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    return {
      locks: createDynamoLocks(handle),
      lapse: async (key) => {
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: { pk: systemKey("Lock", key), sk: SELF_SORT_KEY },
            UpdateExpression: "SET expiresAt = :past",
            ExpressionAttributeValues: { ":past": 1 },
          }),
        );
      },
    };
  },
  dynamoTestEndpoint ? describe : describe.skip,
);
