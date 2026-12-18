import { randomUUID } from "node:crypto";
import { describeMemoryDocumentContract } from "../contract/memory-document-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMemoryDocumentStore } from "./memory-document-store.dynamodb.js";

describeMemoryDocumentContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    return {
      store: createDynamoMemoryDocumentStore(handle),
      spaceId: `space${id()}`,
      otherSpaceId: `space${id()}`,
      userId: `user${id()}`,
      botId: `bot${id()}`,
    };
  },
  Boolean(dynamoTestEndpoint),
);
