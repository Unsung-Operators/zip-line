import { randomUUID } from "node:crypto";
import { describeMcpOAuthSessionContract } from "../contract/mcp-oauth-session-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMcpOAuthSessionStore } from "./mcp-oauth-session-store.dynamodb.js";

const id = (prefix: string) => `${prefix}${randomUUID().replaceAll("-", "")}`;

describeMcpOAuthSessionContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    return {
      store: createDynamoMcpOAuthSessionStore(handle),
      newActor: async () => ({ spaceId: id("space"), userId: id("user") }),
      newServer: async () => id("mcp"),
      newSessionId: () => `mobile-${randomUUID()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
