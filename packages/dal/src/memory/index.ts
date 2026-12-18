import { registerStore } from "../registry.js";
import { createDynamoMemoryDocumentStore } from "./memory-document-store.dynamodb.js";
import { MEMORY_DOCUMENT_STORE } from "./memory-document-store.js";
import { createPostgresMemoryDocumentStore } from "./memory-document-store.postgres.js";

export * from "./memory-document-store.js";
export { createPostgresMemoryDocumentStore } from "./memory-document-store.postgres.js";

registerStore(MEMORY_DOCUMENT_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("MemoryDocumentStore on postgres needs the database client.");
    return createPostgresMemoryDocumentStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("MemoryDocumentStore on dynamodb needs the DynamoDB handle.");
    return createDynamoMemoryDocumentStore(dynamodb);
  },
});
