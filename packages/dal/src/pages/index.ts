import { registerStore } from "../registry.js";
import { createDynamoPageStore } from "./page-store.dynamodb.js";
import { PAGE_STORE } from "./page-store.js";
import { createPostgresPageStore } from "./page-store.postgres.js";

export * from "./page-store.js";
export { createPostgresPageStore } from "./page-store.postgres.js";

registerStore(PAGE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("PageStore on postgres needs the database client.");
    return createPostgresPageStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("PageStore on dynamodb needs the DynamoDB handle.");
    return createDynamoPageStore(dynamodb);
  },
});
