import { describe, expect, it } from "vitest";
import { createDynamoThreadWorld } from "../contract/dynamo-thread-world.js";
import { describeSubThreadContract } from "../contract/sub-thread-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoChatDirectory, putChatIndexItem } from "../search/chat-directory.dynamodb.js";
import { createDynamoSubThreadStore } from "./sub-thread-store.dynamodb.js";

describeSubThreadContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const store = createDynamoSubThreadStore(handle);
    return { world: await createDynamoThreadWorld(handle), storeFor: () => store };
  },
  Boolean(dynamoTestEndpoint),
);

describe.skipIf(!dynamoTestEndpoint)("SubThreadStore dynamodb: search chat index", () => {
  it("indexes open sub-threads under their readable parent and drops them when closed", async () => {
    const handle = await createTestHandle();
    const store = createDynamoSubThreadStore(handle);
    const directory = createDynamoChatDirectory(handle);
    const world = await createDynamoThreadWorld(handle);
    try {
      const { spaceId, ada, bea } = world;
      await putChatIndexItem(handle, {
        spaceId,
        threadId: world.sharedMain,
        name: "Shared",
        botId: world.sharedBotId,
      });
      await putChatIndexItem(handle, {
        spaceId,
        threadId: world.adaPrivateMain,
        name: "Private",
        memberBotId: "private-bot",
        memberUserId: ada,
      });
      const shared = await store.create(
        { spaceId, userId: ada },
        { parentThreadId: world.sharedMain },
      );
      const mine = await store.create(
        { spaceId, userId: ada },
        { parentThreadId: world.adaPrivateMain },
      );
      const ids = async (userId: string) =>
        (await directory.chats({ spaceId, mode: "my_chats", userId }, 200))
          .map((chat) => chat.threadId)
          .sort();
      const all = [world.sharedMain, world.adaPrivateMain, shared.id, mine.id].sort();
      expect(await ids(ada)).toEqual(all);
      // Another member sees the shared chat and its sub-thread, not ada's private ones.
      expect(await ids(bea)).toEqual([world.sharedMain, shared.id].sort());
      const named = (await directory.chats({ spaceId, mode: "my_chats", userId: ada }, 200)).find(
        (chat) => chat.threadId === shared.id,
      );
      expect(named).toMatchObject({ name: "Shared", botId: world.sharedBotId });
      await store.close({ spaceId, userId: ada }, shared.id);
      expect(await ids(ada)).not.toContain(shared.id);
      await store.reopen({ spaceId, userId: ada }, shared.id);
      expect(await ids(ada)).toContain(shared.id);
      expect(
        (await directory.chats({ spaceId, mode: "bot", userId: ada, botId: "private-bot" }, 200))
          .map((chat) => chat.threadId)
          .sort(),
      ).toEqual([world.adaPrivateMain, mine.id].sort());
    } finally {
      await world.cleanup();
    }
  });
});
