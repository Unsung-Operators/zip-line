import { randomUUID } from "node:crypto";
import { describeComputerContract } from "../contract/computer-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoComputerStore } from "./computer-store.dynamodb.js";

describeComputerContract(
  "dynamodb",
  async () => {
    const store = createDynamoComputerStore(await createTestHandle());
    return {
      store,
      newComputer: async (overrides) => {
        const id = randomUUID();
        return {
          spaceId: "space",
          userId: "user",
          scope: "dedicated",
          scopeKey: `bot:${id}`,
          homeKey: `home-${id}`,
          kind: "fake",
          ...overrides,
        };
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
