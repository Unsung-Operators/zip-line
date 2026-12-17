import { randomUUID } from "node:crypto";
import { describeArtifactContract } from "../contract/artifact-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoArtifactStore } from "./artifact-store.dynamodb.js";

describeArtifactContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    return {
      store: createDynamoArtifactStore(handle),
      spaceId: `space${id()}`,
      otherSpaceId: `space${id()}`,
      userId: `user${id()}`,
      botId: `bot${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
