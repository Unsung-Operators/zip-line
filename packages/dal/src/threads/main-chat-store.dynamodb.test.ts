import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeMainChatContract } from "../contract/main-chat-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoChatDirectory } from "../search/chat-directory.dynamodb.js";
import { createDynamoMainChatStore } from "./main-chat-store.dynamodb.js";
import { createDynamoSubThreadStore } from "./sub-thread-store.dynamodb.js";

const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

describeMainChatContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    return {
      spaceId: id("space"),
      ada: id("ada"),
      bea: id("bea"),
      store: createDynamoMainChatStore(handle),
      // Bots and groups are not DynamoDB items yet; a chat only needs their ids.
      newBot: async () => id("bot"),
      newGroup: async () => id("group"),
      // Every id is unique to the run, so what it wrote is harmless to leave in the test table.
      cleanup: async () => {},
    };
  },
  Boolean(dynamoTestEndpoint),
);

describe.skipIf(!dynamoTestEndpoint)("MainChatStore dynamodb: search chat index", () => {
  it("makes every kind of main chat searchable, with its sub-threads, and keeps the index current", async () => {
    const handle = await createTestHandle();
    const store = createDynamoMainChatStore(handle);
    const subThreads = createDynamoSubThreadStore(handle);
    const directory = createDynamoChatDirectory(handle);
    const spaceId = id("space");
    const [ada, bea, shared, priv, grouped] = [
      id("ada"),
      id("bea"),
      id("bot"),
      id("bot"),
      id("bot"),
    ];
    const groupId = id("group");
    const sharedChat = await store.createBotChat({
      spaceId,
      userId: ada,
      botId: shared,
      name: "Shared",
    });
    const adaChat = (
      await store.ensureMemberChats({ spaceId, userId: ada, bots: [{ id: priv, name: "Private" }] })
    ).get(priv)!;
    const beaChat = (
      await store.ensureMemberChats({ spaceId, userId: bea, bots: [{ id: priv, name: "Private" }] })
    ).get(priv)!;
    const groupChat = await store.createGroupChat({
      spaceId,
      userId: ada,
      groupId,
      name: "Crew",
      botIds: [grouped],
    });
    const sub = await subThreads.create({ spaceId, userId: ada }, { parentThreadId: adaChat });
    const ids = async (
      userId: string,
      mode: "my_chats" | "space" | "bot" = "my_chats",
      botId?: string,
    ) =>
      (await directory.chats({ spaceId, mode, userId, botId, openGroupIds: [groupId] }, 200))
        .map((chat) => chat.threadId)
        .sort();

    expect(await ids(ada)).toEqual([sharedChat.id, adaChat, groupChat.id, sub.id].sort());
    expect(await ids(bea)).toEqual([sharedChat.id, beaChat, groupChat.id].sort());
    expect(await ids(ada, "bot", priv)).toEqual([adaChat, sub.id].sort());
    expect(await ids(ada, "bot", grouped)).toEqual([groupChat.id]);
    const listed = await directory.chats({ spaceId, mode: "my_chats", userId: ada }, 200);
    expect(listed.find((chat) => chat.threadId === sharedChat.id)).toMatchObject({
      name: "Shared",
      botId: shared,
    });
    expect(listed.find((chat) => chat.threadId === groupChat.id)).toMatchObject({
      name: "Crew",
      groupId,
    });

    await store.syncChatIndex({ spaceId, threadId: sharedChat.id, name: "Renamed" });
    await store.syncChatIndex({ spaceId, threadId: groupChat.id, groupBotIds: [grouped, priv] });
    await store.syncChatIndex({ spaceId, threadId: adaChat, archived: true });
    const after = await directory.chats({ spaceId, mode: "my_chats", userId: ada }, 200);
    expect(after.find((chat) => chat.threadId === sharedChat.id)?.name).toBe("Renamed");
    // An archived private bot's chat and its sub-thread leave the search.
    expect(after.map((chat) => chat.threadId).sort()).toEqual([sharedChat.id, groupChat.id].sort());
    expect(await ids(ada, "bot", priv)).toEqual([groupChat.id]);
  });
});
