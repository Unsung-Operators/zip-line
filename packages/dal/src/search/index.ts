import { registerStore } from "../registry.js";
import { createDynamoChatDirectory } from "./chat-directory.dynamodb.js";
import { createDynamoMessageSearchStore } from "./message-search-store.dynamodb.js";
import { MESSAGE_SEARCH_STORE } from "./message-search-store.js";
import { createPostgresMessageSearchStore } from "./message-search-store.postgres.js";

export * from "./message-search-store.js";
export { createPostgresMessageSearchStore } from "./message-search-store.postgres.js";

registerStore(MESSAGE_SEARCH_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("MessageSearchStore on postgres needs the database client.");
    return createPostgresMessageSearchStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("MessageSearchStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMessageSearchStore(dynamodb, { chats: createDynamoChatDirectory(dynamodb) });
  },
});
