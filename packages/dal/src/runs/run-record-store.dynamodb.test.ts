import { randomUUID } from "node:crypto";
import { describeRunRecordContract } from "../contract/run-record-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRunLeaseStore } from "./run-lease-store.dynamodb.js";
import { createDynamoRunRecordStore } from "./run-record-store.dynamodb.js";

describeRunRecordContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const spaceId = `space${randomUUID().replaceAll("-", "")}`;
    const threadId = `thread${randomUUID().replaceAll("-", "")}`;
    return {
      records: createDynamoRunRecordStore(handle),
      leases: createDynamoRunLeaseStore(handle),
      newRun: async (overrides) => ({
        spaceId,
        runId: `run${randomUUID().replaceAll("-", "")}`,
        botId: "bot",
        threadId,
        taskId: "task",
        userId: "user",
        trigger: "user_message",
        ...overrides,
      }),
    };
  },
  Boolean(dynamoTestEndpoint),
);
