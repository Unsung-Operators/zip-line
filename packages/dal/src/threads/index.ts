import { registerStore } from "../registry.js";
import { createDynamoMainChatStore } from "./main-chat-store.dynamodb.js";
import { MAIN_CHAT_STORE } from "./main-chat-store.js";
import { createPostgresMainChatStore } from "./main-chat-store.postgres.js";
import { createDynamoSubThreadStore } from "./sub-thread-store.dynamodb.js";
import { SUB_THREAD_STORE } from "./sub-thread-store.js";
import { createPostgresSubThreadStore } from "./sub-thread-store.postgres.js";
import { createDynamoThreadHistoryStore } from "./thread-history-store.dynamodb.js";
import { THREAD_HISTORY_STORE } from "./thread-history-store.js";
import { createPostgresThreadHistoryStore } from "./thread-history-store.postgres.js";
import { createDynamoThreadReadStore } from "./thread-read-store.dynamodb.js";
import { THREAD_READ_STORE } from "./thread-read-store.js";
import { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";
import { createDynamoThreadUnreadStore } from "./thread-unread-store.dynamodb.js";
import { THREAD_UNREAD_STORE } from "./thread-unread-store.js";
import { createPostgresThreadUnreadStore } from "./thread-unread-store.postgres.js";

export * from "./main-chat-store.js";
export { createPostgresMainChatStore } from "./main-chat-store.postgres.js";
export * from "./sub-thread-store.js";
export { createPostgresSubThreadStore } from "./sub-thread-store.postgres.js";
export * from "./thread-history-store.js";
export { createPostgresThreadHistoryStore } from "./thread-history-store.postgres.js";
export * from "./thread-read-store.js";
export { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";
export * from "./thread-unread-store.js";
export { createPostgresThreadUnreadStore } from "./thread-unread-store.postgres.js";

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

registerStore(THREAD_UNREAD_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ThreadUnreadStore on postgres needs the database client.");
    return createPostgresThreadUnreadStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ThreadUnreadStore on dynamodb needs the DynamoDB handle.");
    return createDynamoThreadUnreadStore(dynamodb);
  },
});

registerStore(THREAD_HISTORY_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ThreadHistoryStore on postgres needs the database client.");
    return createPostgresThreadHistoryStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ThreadHistoryStore on dynamodb needs the DynamoDB handle.");
    return createDynamoThreadHistoryStore(dynamodb);
  },
});

registerStore(SUB_THREAD_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("SubThreadStore on postgres needs the database client.");
    return createPostgresSubThreadStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("SubThreadStore on dynamodb needs the DynamoDB handle.");
    return createDynamoSubThreadStore(dynamodb);
  },
});

registerStore(MAIN_CHAT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("MainChatStore on postgres needs the database client.");
    return createPostgresMainChatStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("MainChatStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMainChatStore(dynamodb);
  },
});

export type { DynamoThreadEvents, RoutineMessageInput } from "./thread-events.dynamodb.js";
export { createDynamoThreadEvents, DynamoChatUnsupportedError } from "./thread-events.dynamodb.js";
