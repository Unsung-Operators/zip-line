import { randomUUID } from "node:crypto";
import { describePageContract } from "../contract/page-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoPageStore } from "./page-store.dynamodb.js";

describePageContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    return {
      store: createDynamoPageStore(handle),
      spaceId: `space${id()}`,
      otherSpaceId: `space${id()}`,
      userId: `user${id()}`,
      botId: `bot${id()}`,
      otherUserId: `user${id()}`,
      groupId: `group${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
