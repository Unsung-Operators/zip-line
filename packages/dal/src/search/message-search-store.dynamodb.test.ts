import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeMessageSearchContract } from "../contract/message-search-contract.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMessageStore } from "../messages/message-store.dynamodb.js";
import { createDynamoChatDirectory, putChatIndexItem } from "./chat-directory.dynamodb.js";
import { createDynamoMessageSearchStore } from "./message-search-store.dynamodb.js";
import { SearchScopeUnsupportedError } from "./message-search-store.js";

async function world() {
  const handle = await createTestHandle();
  const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
  const id = () => randomUUID().replaceAll("-", "");
  const spaceId = `space${id()}`;
  const botId = `bot${id()}`;
  const userId = `user${id()}`;
  const chat = async (inSpace = spaceId, indexed = true) => {
    const threadId = `thread${id()}`;
    await handle.doc.send(
      new PutCommand({
        TableName: handle.table,
        Item: { pk: tenantKey(inSpace, "Thread", threadId), sk: SELF_SORT_KEY, entity: "Thread" },
      }),
    );
    if (indexed) await putChatIndexItem(handle, { spaceId: inSpace, threadId, name: "Bot", botId });
    return { spaceId: inSpace, threadId, botId, requesterUserId: userId, allowMyChats: true };
  };
  return {
    handle,
    chat,
    messages: createDynamoMessageStore(handle),
    spaceId,
    userId,
    directory: createDynamoChatDirectory(handle),
  };
}

describeMessageSearchContract(
  "dynamodb",
  async () => {
    const { handle, chat, messages, userId, directory } = await world();
    const scope = await chat();
    return {
      store: createDynamoMessageSearchStore(handle, { chats: directory }),
      scope,
      otherScope: await chat(scope.spaceId, false),
      wide: {
        scope,
        sibling: await chat(),
        foreign: await chat(`space${randomUUID().replaceAll("-", "")}`),
        actor: { spaceId: scope.spaceId, userId },
      },
      append: (target, role, blocks) =>
        messages.append(
          { spaceId: target.spaceId, threadId: target.threadId },
          { role, blocks: blocks as never },
        ),
    };
  },
  Boolean(dynamoTestEndpoint),
);

describe.skipIf(!dynamoTestEndpoint)("MessageSearchStore on dynamodb: limits", () => {
  it("stops reading at its budget and says where to continue", async () => {
    const { handle, chat, messages, spaceId } = await world();
    const scope = await chat();
    await messages.append(
      { spaceId, threadId: scope.threadId },
      { role: "user", blocks: text("needle") },
    );
    for (let i = 0; i < 7; i++)
      await messages.append(
        { spaceId, threadId: scope.threadId },
        { role: "user", blocks: text("hay") },
      );
    const store = createDynamoMessageSearchStore(handle, { maxExamined: 3 });
    const found: number[] = [];
    let beforeSeq: number | undefined;
    for (let calls = 0; calls < 5; calls++) {
      const page = await store.searchThreadPage(scope, {
        queries: ["needle"],
        limit: 5,
        beforeSeq,
      });
      found.push(...page.rows.map((row) => row.seq));
      if (page.resumeBeforeSeq === undefined) break;
      beforeSeq = page.resumeBeforeSeq;
    }
    expect(found).toEqual([0]);
    expect(beforeSeq).toBeDefined();
  });

  it("walks chats together within its budget and says where to continue", async () => {
    const { handle, chat, messages, directory } = await world();
    const scope = await chat();
    const other = await chat();
    for (let i = 0; i < 4; i++) {
      await messages.append(
        { spaceId: scope.spaceId, threadId: i % 2 ? scope.threadId : other.threadId },
        { role: "user", blocks: text(i === 0 ? "needle" : "hay") },
      );
    }
    const store = createDynamoMessageSearchStore(handle, { maxExamined: 2, chats: directory });
    let offset = 0;
    const found: string[] = [];
    let steps = 0;
    for (; steps < 10; steps++) {
      const page = await store.searchChatsPage(scope, {
        scope: "my_chats",
        queries: ["needle"],
        offset,
        limit: 5,
      });
      found.push(...page.rows.map((row) => row.threadId));
      offset += page.consumed ?? 0;
      if (!page.more) break;
    }
    expect(found).toEqual([other.threadId]);
    expect(steps).toBeGreaterThan(0);
  });

  it("refuses chat-wide search it cannot enforce instead of widening it", async () => {
    const { handle, chat, directory } = await world();
    const scope = await chat();
    const request = { scope: "my_chats" as const, queries: ["x"], offset: 0, limit: 1 };
    await expect(
      createDynamoMessageSearchStore(handle).searchChatsPage(scope, request),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
    await expect(
      createDynamoMessageSearchStore(handle, { chats: directory }).searchChatsPage(
        { ...scope, channelId: "c" },
        request,
      ),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
    // A directory longer than the chat limit is refused, not cut.
    const long = {
      chats: async () =>
        Array.from({ length: 201 }, (_, n) => ({
          threadId: `t${n}`,
          name: "",
          botId: null,
          groupId: null,
        })),
    };
    await expect(
      createDynamoMessageSearchStore(handle, { chats: long }).searchChatsPage(scope, request),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
  });

  it("keeps the chat directory to readable chats", async () => {
    const { handle, spaceId, userId } = await world();
    const directory = createDynamoChatDirectory(handle);
    const put = (threadId: string, rest: Record<string, unknown>) =>
      putChatIndexItem(handle, { spaceId, threadId, name: threadId, ...rest });
    await put("shared", { botId: "b1" });
    await put("mine", { memberBotId: "b2", memberUserId: userId });
    await put("theirs", { memberBotId: "b2", memberUserId: "someone-else" });
    await put("group", { groupId: "g1", groupBotIds: ["b3"] });
    await put("closed", { groupId: "g2", archived: true });
    const names = async (request: Parameters<typeof directory.chats>[0]) =>
      (await directory.chats(request, 200)).map((chat) => chat.threadId).sort();
    expect(await names({ spaceId, mode: "my_chats", userId })).toEqual(["group", "mine", "shared"]);
    expect(await names({ spaceId, mode: "bot", userId, botId: "b3" })).toEqual(["group"]);
    expect(await names({ spaceId, mode: "space", userId, openGroupIds: [] })).toEqual([
      "mine",
      "shared",
    ]);
    expect(await names({ spaceId, mode: "space", userId, openGroupIds: ["g1"] })).toEqual([
      "group",
      "mine",
      "shared",
    ]);
  });

  it("refuses scopes it cannot enforce instead of widening them", async () => {
    const { handle, chat } = await world();
    const scope = await chat();
    const store = createDynamoMessageSearchStore(handle);
    const request = { queries: ["x"], limit: 1 };
    await expect(
      store.searchThreadPage({ ...scope, channelId: "c" }, request),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
    await expect(
      store.searchThreadPage({ ...scope, ownerOnly: "u" }, request),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
    await expect(
      store.searchThreadPage(scope, { ...request, botId: "someone-else" }),
    ).rejects.toBeInstanceOf(SearchScopeUnsupportedError);
  });
});

const text = (value: string) => [{ kind: "text" as const, text: value }];
