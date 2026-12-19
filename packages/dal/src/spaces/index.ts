import { registerStore } from "../registry.js";
import { createDynamoSpaceDirectoryStore } from "./space-directory-store.dynamodb.js";
import { SPACE_DIRECTORY_STORE } from "./space-directory-store.js";
import { createDynamoSpaceMembershipStore } from "./space-membership-store.dynamodb.js";
import { SPACE_MEMBERSHIP_STORE } from "./space-membership-store.js";
import { createPostgresSpaceMembershipStore } from "./space-membership-store.postgres.js";
import { createDynamoSpaceStateStore } from "./space-state-store.dynamodb.js";
import { SPACE_STATE_STORE } from "./space-state-store.js";
import { createPostgresSpaceStateStore } from "./space-state-store.postgres.js";

export { createDynamoSpaceDirectoryStore } from "./space-directory-store.dynamodb.js";
export * from "./space-directory-store.js";
export * from "./space-membership-store.js";
export { createPostgresSpaceMembershipStore } from "./space-membership-store.postgres.js";
export { createDynamoSpaceStateStore } from "./space-state-store.dynamodb.js";
export * from "./space-state-store.js";
export { createPostgresSpaceStateStore } from "./space-state-store.postgres.js";

registerStore(SPACE_MEMBERSHIP_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("SpaceMembershipStore on postgres needs the database client.");
    return createPostgresSpaceMembershipStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("SpaceMembershipStore on dynamodb needs the DynamoDB handle.");
    return createDynamoSpaceMembershipStore(dynamodb);
  },
});

registerStore(SPACE_STATE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("SpaceStateStore on postgres needs the database client.");
    return createPostgresSpaceStateStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("SpaceStateStore on dynamodb needs the DynamoDB handle.");
    return createDynamoSpaceStateStore(dynamodb);
  },
});

// DynamoDB only: on PostgreSQL the database client reads spaces directly.
registerStore(SPACE_DIRECTORY_STORE, {
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("SpaceDirectoryStore on dynamodb needs the DynamoDB handle.");
    return createDynamoSpaceDirectoryStore(dynamodb);
  },
});
