import { registerStore } from "../registry.js";
import { createDynamoMcpOAuthSessionStore } from "./mcp-oauth-session-store.dynamodb.js";
import { MCP_OAUTH_SESSION_STORE } from "./mcp-oauth-session-store.js";
import { createPostgresMcpOAuthSessionStore } from "./mcp-oauth-session-store.postgres.js";
import { createDynamoMcpServerHealthStore } from "./mcp-server-health-store.dynamodb.js";
import { MCP_SERVER_HEALTH_STORE } from "./mcp-server-health-store.js";
import { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";

export * from "./mcp-oauth-session-store.js";
export { createPostgresMcpOAuthSessionStore } from "./mcp-oauth-session-store.postgres.js";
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

registerStore(MCP_OAUTH_SESSION_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("McpOAuthSessionStore on postgres needs the database client.");
    return createPostgresMcpOAuthSessionStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("McpOAuthSessionStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMcpOAuthSessionStore(dynamodb);
  },
});
