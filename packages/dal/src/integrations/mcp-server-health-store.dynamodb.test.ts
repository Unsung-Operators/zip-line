import { randomUUID } from "node:crypto";
import { describeMcpServerHealthContract } from "../contract/mcp-server-health-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import {
  createDynamoMcpServerHealthItem,
  createDynamoMcpServerHealthStore,
} from "./mcp-server-health-store.dynamodb.js";

describeMcpServerHealthContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => `mcp${randomUUID().replaceAll("-", "")}`;
    return {
      store: createDynamoMcpServerHealthStore(handle),
      newServer: async () => {
        const serverId = id();
        await createDynamoMcpServerHealthItem(handle, serverId);
        return serverId;
      },
      missingId: id(),
    };
  },
  Boolean(dynamoTestEndpoint),
);
