import { randomUUID } from "node:crypto";
import { describeScratchpadContract } from "../contract/scratchpad-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoScratchpadStore } from "./scratchpad-store.dynamodb.js";

describeScratchpadContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    const spaceId = `space${id()}`;
    const botId = `bot${id()}`;
    return {
      store: createDynamoScratchpadStore(handle),
      shared: { spaceId, botId, memberUserId: null },
      member: { spaceId, botId, memberUserId: `user${id()}` },
      otherBot: { spaceId, botId: `bot${id()}`, memberUserId: null },
      otherSpace: { spaceId: `space${id()}`, botId, memberUserId: null },
      userId: `user${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
