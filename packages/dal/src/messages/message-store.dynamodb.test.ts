import { randomUUID } from "node:crypto";
import { describeMessageContract } from "../contract/message-contract.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMessageStore } from "./message-store.dynamodb.js";

describeMessageContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    const id = () => randomUUID().replaceAll("-", "");
    const spaceId = `space${id()}`;
    const chat = async () => {
      const threadId = `thread${id()}`;
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: { pk: tenantKey(spaceId, "Thread", threadId), sk: SELF_SORT_KEY, entity: "Thread" },
        }),
      );
      return { spaceId, threadId };
    };
    return {
      store: createDynamoMessageStore(handle),
      thread: await chat(),
      otherThread: await chat(),
      missingThread: { spaceId, threadId: `missing${id()}` },
    };
  },
  Boolean(dynamoTestEndpoint),
);
