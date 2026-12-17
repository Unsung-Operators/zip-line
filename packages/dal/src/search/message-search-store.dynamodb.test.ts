import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { describeMessageSearchContract } from "../contract/message-search-contract.js";
import { SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoMessageStore } from "../messages/message-store.dynamodb.js";
import { createDynamoMessageSearchStore } from "./message-search-store.dynamodb.js";
import { SearchScopeUnsupportedError } from "./message-search-store.js";

async function world() {
  const handle = await createTestHandle();
  const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
  const id = () => randomUUID().replaceAll("-", "");
  const spaceId = `space${id()}`;
  const botId = `bot${id()}`;
  const chat = async () => {
    const threadId = `thread${id()}`;
    await handle.doc.send(
      new PutCommand({
        TableName: handle.table,
        Item: { pk: tenantKey(spaceId, "Thread", threadId), sk: SELF_SORT_KEY, entity: "Thread" },
      }),
    );
    return { spaceId, threadId, botId };
  };
  return { handle, chat, messages: createDynamoMessageStore(handle), spaceId };
}

describeMessageSearchContract(
  "dynamodb",
  async () => {
    const { handle, chat, messages, spaceId } = await world();
    return {
      store: createDynamoMessageSearchStore(handle),
      scope: await chat(),
      otherScope: await chat(),
      append: (scope, role, blocks) =>
        messages.append({ spaceId, threadId: scope.threadId }, { role, blocks: blocks as never }),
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
