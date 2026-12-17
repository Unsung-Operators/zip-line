import { registerStore } from "../registry.js";
import { createDynamoThreadReadStore } from "./thread-read-store.dynamodb.js";
import { THREAD_READ_STORE } from "./thread-read-store.js";
import { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";

export * from "./thread-read-store.js";
export { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";

registerStore(THREAD_READ_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ThreadReadStore on postgres needs the database client.");
    return createPostgresThreadReadStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ThreadReadStore on dynamodb needs the DynamoDB handle.");
    return createDynamoThreadReadStore(dynamodb);
  },
});
