import { registerStore } from "../registry.js";
import { createDynamoRunLeaseStore } from "./run-lease-store.dynamodb.js";
import { RUN_LEASE_STORE } from "./run-lease-store.js";
import { createPostgresRunLeaseStore } from "./run-lease-store.postgres.js";

export * from "./run-lease-store.js";

registerStore(RUN_LEASE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("RunLeaseStore on postgres needs the database client.");
    return createPostgresRunLeaseStore(postgres.prisma);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("RunLeaseStore on dynamodb needs the DynamoDB handle.");
    return createDynamoRunLeaseStore(dynamodb);
  },
});
