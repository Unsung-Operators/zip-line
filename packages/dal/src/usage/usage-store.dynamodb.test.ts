import { randomUUID } from "node:crypto";
import { describeUsageContract } from "../contract/usage-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoUsageStore } from "./usage-store.dynamodb.js";

const id = () => randomUUID().replaceAll("-", "");

describeUsageContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const spaceId = `space${id()}`;
    return {
      store: createDynamoUsageStore(handle),
      scope: { spaceId, userId: `user${id()}` },
      otherSpace: { spaceId: `space${id()}`, userId: `user${id()}` },
      otherUser: { spaceId, userId: `user${id()}` },
      callId: () => `call${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
