import { describeAccountContract } from "../contract/account-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoAccountStore } from "./account-store.dynamodb.js";

describeAccountContract(
  "dynamodb",
  async () => ({
    store: createDynamoAccountStore(await createTestHandle()),
    newUser: async () => `user${crypto.randomUUID().replaceAll("-", "")}`,
  }),
  Boolean(dynamoTestEndpoint),
);
