import { randomUUID } from "node:crypto";
import { describeSpaceStateContract } from "../contract/space-state-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoSpaceStateStore } from "./space-state-store.dynamodb.js";

describeSpaceStateContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => `space${randomUUID().replaceAll("-", "")}`;
    return {
      store: createDynamoSpaceStateStore(handle),
      spaces: [id(), id(), id()],
      missingSpaceId: id(),
    };
  },
  Boolean(dynamoTestEndpoint),
);
