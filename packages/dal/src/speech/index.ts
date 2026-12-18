import { registerStore } from "../registry.js";
import { createDynamoSpendCapStore } from "./spend-cap-store.dynamodb.js";
import { SPEND_CAP_STORE } from "./spend-cap-store.js";
import { createPostgresSpendCapStore } from "./spend-cap-store.postgres.js";

export * from "./spend-cap-store.js";
export { createPostgresSpendCapStore } from "./spend-cap-store.postgres.js";

registerStore(SPEND_CAP_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("SpendCapStore on postgres needs the database client.");
    return createPostgresSpendCapStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("SpendCapStore on dynamodb needs the DynamoDB handle.");
    return createDynamoSpendCapStore(dynamodb);
  },
});
