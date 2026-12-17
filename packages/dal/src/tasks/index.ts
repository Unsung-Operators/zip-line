import { registerStore } from "../registry.js";
import { createDynamoScratchpadStore } from "./scratchpad-store.dynamodb.js";
import { SCRATCHPAD_STORE } from "./scratchpad-store.js";
import { createPostgresScratchpadStore } from "./scratchpad-store.postgres.js";

export * from "./scratchpad-store.js";
export { createPostgresScratchpadStore } from "./scratchpad-store.postgres.js";

registerStore(SCRATCHPAD_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ScratchpadStore on postgres needs the database client.");
    return createPostgresScratchpadStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ScratchpadStore on dynamodb needs the DynamoDB handle.");
    return createDynamoScratchpadStore(dynamodb);
  },
});
