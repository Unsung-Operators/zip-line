import { randomUUID } from "node:crypto";
import type { AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  ensureMainTable,
  MAIN_CHAT_STORE,
  MESSAGE_STORE,
  RUN_RECORD_STORE,
} from "@rakazo/dal";
import { describe, expect, it } from "vitest";
import { createDynamoChat } from "./dynamo-chat-turn.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

function fakeRuntime(script: (request: AgentRunRequest) => string | Error): {
  runtime: AgentRuntime;
  requests: AgentRunRequest[];
} {
  const requests: AgentRunRequest[] = [];
  const runtime: AgentRuntime = {
    describe: () => ({
      id: "fake",
      contractVersion: "1",
      adapterVersion: "0",
      capabilities: { streaming: true, compaction: false, tools: false, scripted: true },
    }),
    abort: async () => undefined,
    async *run(request) {
      requests.push(request);
      const result = script(request);
      if (result instanceof Error) throw result;
      yield { type: "text", text: result };
      yield { type: "done" };
    },
  };
  return { runtime, requests };
}

async function setup(script: (request: AgentRunRequest) => string | Error) {
  const env = {
    ...process.env,
    DB_BACKEND: "dynamodb",
    DYNAMODB_TABLE: "zipline-adapters-chat-test",
    CHAT_MODEL_PROVIDER: "fake",
    CHAT_MODEL_ID: "fake-1",
  };
  const handle = await createDynamoHandle(env);
  await ensureMainTable(handle.client, handle.table);
  const dal = await createDalFromEnv({ env });
  const spaceId = id("space");
  const userId = id("user");
  const bot = await dal.store(BOT_STORE).create({
    spaceId,
    userId,
    name: "Ada",
    color: "#112233",
    instructions: "Be brief.",
  });
  if (!bot) throw new Error("bot not created");
  const chat = await dal
    .store(MAIN_CHAT_STORE)
    .createBotChat({ spaceId, userId, botId: bot.id, name: "Ada" });
  const { runtime, requests } = fakeRuntime(script);
  const dynamo = await createDynamoChat(runtime, { env, workerId: "w-test" });
  const send = (text: string, clientNonce: string) =>
    dynamo.events.sendUserMessage({
      spaceId,
      threadId: chat.id,
      botId: bot.id,
      userId,
      authorUserId: userId,
      blocks: [{ kind: "text", text }],
      prompt: text,
      trigger: "user",
      clientNonce,
    });
  return { dal, dynamo, spaceId, threadId: chat.id, send, requests };
}

describe.skipIf(!endpoint)("DynamoDB chat turn", () => {
  it("answers a message from history and persists the reply", async () => {
    const t = await setup((request) => `echo: ${request.prompt} (${request.history.length})`);
    const first = await t.send("hello", "n1");
    const ref = { spaceId: t.spaceId, runId: first.runId as string };
    expect(await t.dynamo.runTurn(ref)).toBe("completed");
    const second = await t.send("again", "n2");
    expect(await t.dynamo.runTurn({ spaceId: t.spaceId, runId: second.runId as string })).toBe(
      "completed",
    );
    const request = t.requests.at(-1) as AgentRunRequest;
    expect(request.instructions).toBe("Be brief.");
    expect(request.prompt).toBe("again");
    expect(request.history.map((m) => m.role)).toEqual(["user", "assistant"]);
    expect(request.model).toMatchObject({ provider: "fake", id: "fake-1" });
    const messages = await t.dal
      .store(MESSAGE_STORE)
      .listBefore({ threadId: t.threadId, spaceId: t.spaceId }, { limit: 10 });
    expect(messages.map((m) => m.role)).toEqual(["bot", "user", "bot", "user"]);
    const run = await t.dal.store(RUN_RECORD_STORE).get(ref);
    expect(run?.status).toBe("completed");
  });

  it("does nothing for a finished run and records a failed one", async () => {
    const t = await setup(() => new Error("provider down"));
    const sent = await t.send("hi", "n1");
    const ref = { spaceId: t.spaceId, runId: sent.runId as string };
    expect(await t.dynamo.runTurn(ref)).toBe("failed");
    expect(await t.dynamo.runTurn(ref)).toBe("skipped");
    const run = await t.dal.store(RUN_RECORD_STORE).get(ref);
    expect(run?.status).toBe("failed");
    expect(run?.error).toContain("provider down");
  });
});
