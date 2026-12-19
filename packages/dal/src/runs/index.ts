import { registerStore } from "../registry.js";
import { createDynamoRunLeaseStore } from "./run-lease-store.dynamodb.js";
import { RUN_LEASE_STORE } from "./run-lease-store.js";
import { createPostgresRunLeaseStore } from "./run-lease-store.postgres.js";
import { createDynamoRunRecordStore } from "./run-record-store.dynamodb.js";
import { RUN_RECORD_STORE } from "./run-record-store.js";
import { createPostgresRunRecordStore } from "./run-record-store.postgres.js";

export * from "./run-lease-store.js";
export * from "./run-record-store.js";

registerStore(RUN_LEASE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("RunLeaseStore on postgres needs the database client.");
    return createPostgresRunLeaseStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("RunLeaseStore on dynamodb needs the DynamoDB handle.");
    return createDynamoRunLeaseStore(dynamodb);
  },
});

registerStore(RUN_RECORD_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("RunRecordStore on postgres needs the database client.");
    return createPostgresRunRecordStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("RunRecordStore on dynamodb needs the DynamoDB handle.");
    return createDynamoRunRecordStore(dynamodb);
  },
});
