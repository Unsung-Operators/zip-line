import { describeBotContract } from "../contract/bot-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoBotStore } from "./bot-store.dynamodb.js";

const id = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;

describeBotContract(
  "dynamodb",
  async () => ({
    store: createDynamoBotStore(await createTestHandle()),
    newOwner: async () => ({ spaceId: id("space"), userId: id("user") }),
  }),
  Boolean(dynamoTestEndpoint),
);
