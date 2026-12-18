import { randomUUID } from "node:crypto";
import { describeMcpServerAssignmentContract } from "../contract/mcp-server-assignment-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMcpServerAssignmentStore } from "./mcp-server-assignment-store.dynamodb.js";

const id = (prefix: string) => `${prefix}${randomUUID().replaceAll("-", "")}`;

describeMcpServerAssignmentContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    return {
      store: createDynamoMcpServerAssignmentStore(handle),
      newOwner: async () => ({ spaceId: id("space"), userId: id("user") }),
      newBot: async () => id("bot"),
      newServer: async () => id("mcp"),
      limitTools: async ({ spaceId, userId }, botId, serverId, tools) => {
        const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
        const { tenantKey, childSortKey } = await import("../dynamodb/keys.js");
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: {
              pk: tenantKey(spaceId, "McpAssignmentOwner", userId),
              sk: childSortKey("Bot", `${botId}#${serverId}`),
            },
            UpdateExpression: "SET allowAllTools = :off, allowedTools = :tools",
            ExpressionAttributeValues: { ":off": false, ":tools": tools },
          }),
        );
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
