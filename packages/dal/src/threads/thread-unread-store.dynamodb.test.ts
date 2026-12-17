import { createDynamoThreadWorld } from "../contract/dynamo-thread-world.js";
import { describeThreadUnreadContract } from "../contract/thread-unread-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoThreadReadStore } from "./thread-read-store.dynamodb.js";
import { createDynamoThreadUnreadStore } from "./thread-unread-store.dynamodb.js";

describeThreadUnreadContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const unread = createDynamoThreadUnreadStore(handle);
    const reads = createDynamoThreadReadStore(handle);
    return { world: await createDynamoThreadWorld(handle), storesFor: () => ({ unread, reads }) };
  },
  Boolean(dynamoTestEndpoint),
);
