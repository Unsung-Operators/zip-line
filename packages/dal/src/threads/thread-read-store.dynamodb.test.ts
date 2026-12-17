import { randomUUID } from "node:crypto";
import { describeThreadReadContract } from "../contract/thread-read-contract.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoThreadReadStore } from "./thread-read-store.dynamodb.js";

describeThreadReadContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    const id = () => randomUUID().replaceAll("-", "");
    const reader = { spaceId: `space${id()}`, threadId: `thread${id()}`, userId: `user${id()}` };
    const setLatestSeq = async (seq: number) => {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: {
            pk: tenantKey(reader.spaceId, "Thread", reader.threadId),
            sk: SELF_SORT_KEY,
            entity: "Thread",
            nextMessageSeq: seq + 1,
          },
        }),
      );
    };
    await setLatestSeq(5);
    return {
      store: createDynamoThreadReadStore(handle),
      reader,
      setLatestSeq,
      missingThread: { ...reader, threadId: `missing${id()}` },
    };
  },
  Boolean(dynamoTestEndpoint),
);
