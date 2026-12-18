import { randomUUID } from "node:crypto";
import { describeRoutineContract } from "../contract/routine-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";

describeRoutineContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    return {
      store: createDynamoRoutineStore(handle),
      spaceId: `space${id()}`,
      botId: `bot${id()}`,
      userId: `user${id()}`,
      otherSpaceId: `space${id()}`,
      otherBotId: `bot${id()}`,
      otherUserId: `user${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
