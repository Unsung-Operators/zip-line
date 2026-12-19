import { randomUUID } from "node:crypto";
import { describeRoutineContract } from "../contract/routine-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";

describeRoutineContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    const paused = new Set<string>();
    return {
      store: createDynamoRoutineStore(handle, {
        pausedSpaces: async (ids) => new Set(ids.filter((space) => paused.has(space))),
      }),
      pauseSpace: async (space: string) => {
        paused.add(space);
      },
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
