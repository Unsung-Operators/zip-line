import { registerStore } from "../registry.js";
import { createDynamoSpaceMembershipStore } from "./space-membership-store.dynamodb.js";
import { SPACE_MEMBERSHIP_STORE } from "./space-membership-store.js";
import { createPostgresSpaceMembershipStore } from "./space-membership-store.postgres.js";

export * from "./space-membership-store.js";
export { createPostgresSpaceMembershipStore } from "./space-membership-store.postgres.js";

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
