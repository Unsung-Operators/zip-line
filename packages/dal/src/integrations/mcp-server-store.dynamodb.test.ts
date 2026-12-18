import { describeMcpServerContract } from "../contract/mcp-server-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMcpServerStore } from "./mcp-server-store.dynamodb.js";

const id = (prefix: string) => `${prefix}${crypto.randomUUID().replaceAll("-", "")}`;

describeMcpServerContract(
  "dynamodb",
  async () => ({
    store: createDynamoMcpServerStore(await createTestHandle()),
    newOwner: async () => ({ spaceId: id("space"), userId: id("user") }),
  }),
  Boolean(dynamoTestEndpoint),
);
