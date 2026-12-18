import { randomUUID } from "node:crypto";
import { describeComputerLeaseContract } from "../contract/computer-lease-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoComputerLeaseStore } from "./computer-lease-store.dynamodb.js";

describeComputerLeaseContract(
  "dynamodb",
  async () => ({
    store: createDynamoComputerLeaseStore(await createTestHandle()),
    newComputerId: async () => randomUUID(),
  }),
  Boolean(dynamoTestEndpoint),
);
