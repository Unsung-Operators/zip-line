import { registerStore } from "../registry.js";
import { createDynamoMcpServerHealthStore } from "./mcp-server-health-store.dynamodb.js";
import { MCP_SERVER_HEALTH_STORE } from "./mcp-server-health-store.js";
import { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";

export * from "./mcp-server-health-store.js";
export { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";

registerStore(MCP_SERVER_HEALTH_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("McpServerHealthStore on postgres needs the database client.");
    return createPostgresMcpServerHealthStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("McpServerHealthStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMcpServerHealthStore(dynamodb);
  },
});
