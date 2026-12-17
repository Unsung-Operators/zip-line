import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { historyMessageKeys } from "../threads/thread-history-store.dynamodb.js";
import type { ThreadWorld } from "./thread-world.js";

/** The same world as items in the DynamoDB table. */
export async function createDynamoThreadWorld(handle: DynamoHandle): Promise<ThreadWorld> {
  const { PutCommand, DeleteCommand, QueryCommand } = await import("@aws-sdk/lib-dynamodb");
  const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;
  const spaceId = id("space");
  const ada = id("ada");
  const bea = id("bea");
  const sharedBotId = id("bot");
  const privateBotId = id("bot");
  const sharedMain = id("thread");
  const adaPrivateMain = id("thread");
  const beaPrivateMain = id("thread");
  const put = (item: Record<string, unknown>) =>
    handle.doc.send(new PutCommand({ TableName: handle.table, Item: item }));
  const thread = (threadId: string, attributes: Record<string, unknown>) =>
    put({
      pk: tenantKey(spaceId, "Thread", threadId),
      sk: SELF_SORT_KEY,
      entity: "Thread",
      id: threadId,
      spaceId,
      nextMessageSeq: 0,
      createdAt: Date.now(),
      v: 1,
      ...attributes,
    });
  await thread(sharedMain, { botId: sharedBotId, userId: ada });
  await thread(adaPrivateMain, { memberBotId: privateBotId, memberUserId: ada, userId: ada });
  await thread(beaPrivateMain, { memberBotId: privateBotId, memberUserId: bea, userId: bea });
  return {
    spaceId,
    ada,
    bea,
    sharedBotId,
    sharedMain,
    adaPrivateMain,
    beaPrivateMain,
    async addMessage(threadId, seq, createdAt = new Date()) {
      const messageId = id("msg");
      const keys = historyMessageKeys({ spaceId, threadId }, { id: messageId, seq });
      await put({
        ...keys,
        entity: "Message",
        id: messageId,
        threadId,
        seq,
        role: "user",
        blocks: [{ kind: "text", text: `message ${seq}` }],
        createdAt: createdAt.getTime(),
      });
      return messageId;
    },
    async cleanup() {
      // The world's partitions are unique to it; remove what it wrote so the table stays small.
      for (const threadId of [sharedMain, adaPrivateMain, beaPrivateMain]) {
        const pk = tenantKey(spaceId, "Thread", threadId);
        const found = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            KeyConditionExpression: "pk = :pk",
            ExpressionAttributeValues: { ":pk": pk },
          }),
        );
        for (const item of found.Items ?? []) {
          await handle.doc.send(
            new DeleteCommand({ TableName: handle.table, Key: { pk, sk: item.sk } }),
          );
        }
      }
    },
  };
}
