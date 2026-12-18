import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listThreadsFromTool,
  readThreadFromTool,
  sendToThreadFromTool,
  startThreadFromTool,
  THREAD_TOOL_NAMES,
  threadToolsOffered,
} from "./thread-tasks.js";

const main = {
  parentThreadId: null,
  groupId: null,
  botId: "b",
  memberBotId: null,
  helperBotId: null,
  externalConversationId: null,
};

afterEach(() => vi.unstubAllEnvs());

describe("thread tools offer", () => {
  it("is offered only in a bot's main chat with the flag on", () => {
    expect(threadToolsOffered(main, {})).toBe(true);
    expect(threadToolsOffered({ ...main, parentThreadId: "p" }, {})).toBe(false);
    expect(threadToolsOffered({ ...main, groupId: "g" }, {})).toBe(false);
    expect(threadToolsOffered({ ...main, helperBotId: "b" }, {})).toBe(false);
    expect(threadToolsOffered({ ...main, externalConversationId: "x" }, {})).toBe(false);
    expect(threadToolsOffered(main, { RAKAZO_FEATURE_THREAD_TOOLS: "false" })).toBe(false);
  });

  it("names four tools", () => {
    expect([...THREAD_TOOL_NAMES].sort()).toEqual([
      "list_threads",
      "read_thread",
      "send_to_thread",
      "start_thread",
    ]);
  });
});

describe("thread tools with the flag off", () => {
  const prisma = new Proxy(
    {},
    {
      get: () => {
        throw new Error("touched the database");
      },
    },
  );
  const base = {
    deps: { prisma },
    run: { spaceId: "s", userId: "u" },
    runId: "r",
    bot: { id: "b" },
    thread: main,
    privateMemberUserId: null,
  };
  const ctx = base as never;

  it("rejects every tool without touching the database", async () => {
    vi.stubEnv("RAKAZO_FEATURE_THREAD_TOOLS", "off");
    const off = { error: "Thread tools are turned off on this server." };
    expect(await startThreadFromTool(ctx, { title: "t", prompt: "p", effectKey: "e" })).toEqual(
      off,
    );
    expect(
      await sendToThreadFromTool(ctx, { threadId: "x", message: "m", effectKey: "e" }),
    ).toEqual(off);
    expect(await listThreadsFromTool(ctx, {})).toEqual(off);
    expect(await readThreadFromTool(ctx, { threadId: "x" })).toEqual(off);
  });

  it("refuses a sub-thread caller", async () => {
    const sub = { ...base, thread: { ...main, parentThreadId: "p" } } as never;
    const result = await listThreadsFromTool(sub, {});
    expect(result).toHaveProperty("error");
  });
});
