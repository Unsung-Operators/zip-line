import { createDynamoThreadWorld } from "../contract/dynamo-thread-world.js";
import { describeThreadHistoryContract } from "../contract/thread-history-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoThreadHistoryStore } from "./thread-history-store.dynamodb.js";

describeThreadHistoryContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    return {
      world: await createDynamoThreadWorld(handle),
      store: createDynamoThreadHistoryStore(handle),
    };
  },
  Boolean(dynamoTestEndpoint),
);
