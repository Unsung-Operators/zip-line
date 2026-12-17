import { registerStore } from "../registry.js";
import { createDynamoUsageStore } from "./usage-store.dynamodb.js";
import { USAGE_STORE } from "./usage-store.js";
import { createPostgresUsageStore } from "./usage-store.postgres.js";

export * from "./usage-store.js";
export { createPostgresUsageStore } from "./usage-store.postgres.js";

registerStore(USAGE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("UsageStore on postgres needs the database client.");
    return createPostgresUsageStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("UsageStore on dynamodb needs the DynamoDB handle.");
    return createDynamoUsageStore(dynamodb);
  },
});
