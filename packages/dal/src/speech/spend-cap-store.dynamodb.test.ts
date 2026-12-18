import { describeSpendCapContract } from "../contract/spend-cap-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoSpendCapStore } from "./spend-cap-store.dynamodb.js";

describeSpendCapContract(
  "dynamodb",
  async () => ({ store: createDynamoSpendCapStore(await createTestHandle()) }),
  Boolean(dynamoTestEndpoint),
);
