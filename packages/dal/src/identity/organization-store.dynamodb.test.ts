import { describeOrganizationContract } from "../contract/organization-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoOrganizationStore } from "./organization-store.dynamodb.js";

describeOrganizationContract(
  "dynamodb",
  async () => ({
    store: createDynamoOrganizationStore(await createTestHandle()),
  }),
  Boolean(dynamoTestEndpoint),
);
