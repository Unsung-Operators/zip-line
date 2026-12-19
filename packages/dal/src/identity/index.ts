import { registerStore } from "../registry.js";
import { createDynamoAccountStore } from "./account-store.dynamodb.js";
import { ACCOUNT_STORE } from "./account-store.js";
import { createPostgresAccountStore } from "./account-store.postgres.js";
import { createDynamoAuthAdapter } from "./auth-adapter.dynamodb.js";
import { AUTH_DATABASE_STORE } from "./auth-database-store.js";
import { createDynamoBotStore } from "./bot-store.dynamodb.js";
import { BOT_STORE } from "./bot-store.js";
import { createPostgresBotStore } from "./bot-store.postgres.js";
import { createDynamoOrganizationStore } from "./organization-store.dynamodb.js";
import { ORGANIZATION_STORE } from "./organization-store.js";
import { createPostgresOrganizationStore } from "./organization-store.postgres.js";

export * from "./account-store.js";
export { createPostgresAccountStore } from "./account-store.postgres.js";
export { createDynamoAuthAdapter } from "./auth-adapter.dynamodb.js";
export * from "./auth-database-store.js";
export * from "./bot-store.js";
export { createPostgresBotStore } from "./bot-store.postgres.js";
export * from "./organization-store.js";
export { createPostgresOrganizationStore } from "./organization-store.postgres.js";

registerStore(ACCOUNT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("AccountStore on postgres needs the database client.");
    return createPostgresAccountStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("AccountStore on dynamodb needs the DynamoDB handle.");
    return createDynamoAccountStore(dynamodb);
  },
});

registerStore(ORGANIZATION_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("OrganizationStore on postgres needs the database client.");
    return createPostgresOrganizationStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("OrganizationStore on dynamodb needs the DynamoDB handle.");
    return createDynamoOrganizationStore(dynamodb);
  },
});

registerStore(BOT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("BotStore on postgres needs the database client.");
    return createPostgresBotStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("BotStore on dynamodb needs the DynamoDB handle.");
    return createDynamoBotStore(dynamodb);
  },
});

registerStore(AUTH_DATABASE_STORE, {
  postgres: () => ({ adapter: () => undefined }),
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("AuthDatabaseStore on dynamodb needs the DynamoDB handle.");
    return { adapter: () => createDynamoAuthAdapter(dynamodb) };
  },
});
