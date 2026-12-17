import { registerStore } from "../registry.js";
import { createDynamoMessageStore } from "./message-store.dynamodb.js";
import { MESSAGE_STORE } from "./message-store.js";
import { createPostgresMessageStore } from "./message-store.postgres.js";

export * from "./message-store.js";
export { createPostgresMessageStore } from "./message-store.postgres.js";

registerStore(MESSAGE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("MessageStore on postgres needs the database client.");
    return createPostgresMessageStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("MessageStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMessageStore(dynamodb);
  },
});
