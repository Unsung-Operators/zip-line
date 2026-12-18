import { registerStore } from "../registry.js";
import { createDynamoComputerRunStore } from "./computer-run-store.dynamodb.js";
import { COMPUTER_RUN_STORE } from "./computer-run-store.js";
import { createPostgresComputerRunStore } from "./computer-run-store.postgres.js";

export type { ComputerRunStateSource } from "./computer-run-store.dynamodb.js";
export { createDynamoComputerRunStore } from "./computer-run-store.dynamodb.js";
export * from "./computer-run-store.js";
export { createPostgresComputerRunStore } from "./computer-run-store.postgres.js";

registerStore(COMPUTER_RUN_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ComputerRunStore on postgres needs the database client.");
    return createPostgresComputerRunStore(postgres);
  },
  // No dynamodb factory yet: reconcile needs a ComputerStore-backed ComputerRunStateSource, which
  // arrives with the computer state part of D5. Callers can still build the store directly.
});
