import { randomUUID } from "node:crypto";
import { describeRunLeaseContract } from "../contract/run-lease-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRunLeaseStore } from "./run-lease-store.dynamodb.js";

describeRunLeaseContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const spaceId = `space${randomUUID().replaceAll("-", "")}`;
    return {
      store: createDynamoRunLeaseStore(handle),
      otherSpaceId: `${spaceId}x`,
      newRun: async (overrides) => ({
        spaceId,
        runId: `run${randomUUID().replaceAll("-", "")}`,
        botId: "bot",
        threadId: "thread",
        taskId: "task",
        userId: "user",
        trigger: "user_message",
        ...overrides,
      }),
    };
  },
  Boolean(dynamoTestEndpoint),
);
