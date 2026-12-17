import { createDynamoThreadWorld } from "../contract/dynamo-thread-world.js";
import { describeSubThreadContract } from "../contract/sub-thread-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoSubThreadStore } from "./sub-thread-store.dynamodb.js";

describeSubThreadContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const store = createDynamoSubThreadStore(handle);
    return { world: await createDynamoThreadWorld(handle), storeFor: () => store };
  },
  Boolean(dynamoTestEndpoint),
);
