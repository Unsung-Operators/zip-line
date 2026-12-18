import { registerStore } from "../registry.js";
import { createDynamoComputerLeaseStore } from "./computer-lease-store.dynamodb.js";
import { COMPUTER_LEASE_STORE } from "./computer-lease-store.js";
import { createPostgresComputerLeaseStore } from "./computer-lease-store.postgres.js";
import { createDynamoComputerRunStore } from "./computer-run-store.dynamodb.js";
import { COMPUTER_RUN_STORE } from "./computer-run-store.js";
import { createPostgresComputerRunStore } from "./computer-run-store.postgres.js";
import { createDynamoComputerStore } from "./computer-store.dynamodb.js";
import { COMPUTER_STORE } from "./computer-store.js";
import { createPostgresComputerStore } from "./computer-store.postgres.js";
import { computerRunStateSource } from "./computer-store-state-source.js";

export { createDynamoComputerLeaseStore } from "./computer-lease-store.dynamodb.js";
export * from "./computer-lease-store.js";
export { createPostgresComputerLeaseStore } from "./computer-lease-store.postgres.js";
export type { ComputerRunStateSource } from "./computer-run-store.dynamodb.js";
export { createDynamoComputerRunStore } from "./computer-run-store.dynamodb.js";
export * from "./computer-run-store.js";
export { createPostgresComputerRunStore } from "./computer-run-store.postgres.js";
export { createDynamoComputerStore } from "./computer-store.dynamodb.js";
export * from "./computer-store.js";
export { createPostgresComputerStore } from "./computer-store.postgres.js";

registerStore(COMPUTER_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ComputerStore on postgres needs the database client.");
    return createPostgresComputerStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ComputerStore on dynamodb needs the DynamoDB handle.");
    return createDynamoComputerStore(dynamodb);
  },
});

registerStore(COMPUTER_RUN_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ComputerRunStore on postgres needs the database client.");
    return createPostgresComputerRunStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ComputerRunStore on dynamodb needs the DynamoDB handle.");
    return createDynamoComputerRunStore(
      dynamodb,
      computerRunStateSource(createDynamoComputerStore(dynamodb)),
    );
  },
});

registerStore(COMPUTER_LEASE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ComputerLeaseStore on postgres needs the database client.");
    return createPostgresComputerLeaseStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ComputerLeaseStore on dynamodb needs the DynamoDB handle.");
    return createDynamoComputerLeaseStore(dynamodb);
  },
});
