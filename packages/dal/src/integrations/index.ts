import { registerStore } from "../registry.js";
import { createDynamoMcpOAuthSessionStore } from "./mcp-oauth-session-store.dynamodb.js";
import { MCP_OAUTH_SESSION_STORE } from "./mcp-oauth-session-store.js";
import { createPostgresMcpOAuthSessionStore } from "./mcp-oauth-session-store.postgres.js";
import { createDynamoMcpServerAssignmentStore } from "./mcp-server-assignment-store.dynamodb.js";
import { MCP_SERVER_ASSIGNMENT_STORE } from "./mcp-server-assignment-store.js";
import { createPostgresMcpServerAssignmentStore } from "./mcp-server-assignment-store.postgres.js";
import { createDynamoMcpServerHealthStore } from "./mcp-server-health-store.dynamodb.js";
import { MCP_SERVER_HEALTH_STORE } from "./mcp-server-health-store.js";
import { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";
import { createDynamoMcpServerStore } from "./mcp-server-store.dynamodb.js";
import { MCP_SERVER_STORE } from "./mcp-server-store.js";
import { createPostgresMcpServerStore } from "./mcp-server-store.postgres.js";

export * from "./mcp-oauth-session-store.js";
export { createPostgresMcpOAuthSessionStore } from "./mcp-oauth-session-store.postgres.js";
export * from "./mcp-server-assignment-store.js";
export { createPostgresMcpServerAssignmentStore } from "./mcp-server-assignment-store.postgres.js";
export * from "./mcp-server-health-store.js";
export { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";
export * from "./mcp-server-store.js";
export { createPostgresMcpServerStore } from "./mcp-server-store.postgres.js";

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

registerStore(MCP_SERVER_ASSIGNMENT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres)
      throw new Error("McpServerAssignmentStore on postgres needs the database client.");
    return createPostgresMcpServerAssignmentStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb)
      throw new Error("McpServerAssignmentStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMcpServerAssignmentStore(dynamodb);
  },
});

registerStore(MCP_SERVER_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("McpServerStore on postgres needs the database client.");
    return createPostgresMcpServerStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("McpServerStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMcpServerStore(dynamodb);
  },
});
