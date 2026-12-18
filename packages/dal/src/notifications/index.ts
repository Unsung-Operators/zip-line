import { registerStore } from "../registry.js";
import { createDynamoPushRegistrationStore } from "./push-registration-store.dynamodb.js";
import { PUSH_REGISTRATION_STORE } from "./push-registration-store.js";
import { createPostgresPushRegistrationStore } from "./push-registration-store.postgres.js";

export * from "./push-registration-store.js";
export { createPostgresPushRegistrationStore } from "./push-registration-store.postgres.js";

registerStore(PUSH_REGISTRATION_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("PushRegistrationStore on postgres needs the database client.");
    return createPostgresPushRegistrationStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("PushRegistrationStore on dynamodb needs the DynamoDB handle.");
    // Sessions are not on DynamoDB yet, so liveness is the caller's job until they are.
    return createDynamoPushRegistrationStore(dynamodb, { isSessionLive: async () => true });
  },
});
