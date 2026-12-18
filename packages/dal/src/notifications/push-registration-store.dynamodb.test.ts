import { randomUUID } from "node:crypto";
import { describePushRegistrationContract } from "../contract/push-registration-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoPushRegistrationStore } from "./push-registration-store.dynamodb.js";

const id = (prefix: string) => `${prefix}${randomUUID().replaceAll("-", "")}`;

describePushRegistrationContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const live = new Set<string>();
    return {
      store: createDynamoPushRegistrationStore(handle, {
        isSessionLive: async (userId, sessionId) => live.has(`${userId}/${sessionId}`),
      }),
      newUser: async () => {
        const userId = id("user");
        return {
          userId,
          newSession: async () => {
            const sessionId = id("session");
            live.add(`${userId}/${sessionId}`);
            return sessionId;
          },
        };
      },
      endSession: async (user, sessionId) => {
        live.delete(`${user.userId}/${sessionId}`);
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
