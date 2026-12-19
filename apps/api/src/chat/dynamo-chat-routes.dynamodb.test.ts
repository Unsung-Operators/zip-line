import { randomUUID } from "node:crypto";
import type { AgentRuntime } from "@rakazo/adapter-kit";
import { createDynamoChat } from "@rakazo/adapters";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  ensureMainTable,
  MAIN_CHAT_STORE,
  MESSAGE_STORE,
} from "@rakazo/dal";
import { describe, expect, it } from "vitest";
import { dynamoChatRoutes } from "./dynamo-chat-routes.js";

const endpoint = process.env.DYNAMODB_ENDPOINT;
const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

const runtime: AgentRuntime = {
  describe: () => ({
    id: "fake",
    contractVersion: "1",
    adapterVersion: "0",
    capabilities: { streaming: true, compaction: false, tools: false, scripted: true },
  }),
  abort: async () => undefined,
  async *run(request) {
    yield { type: "text", text: `you said: ${request.prompt}` };
    yield { type: "done" };
  },
};

async function setup() {
  const env = {
    ...process.env,
    DB_BACKEND: "dynamodb",
    DYNAMODB_TABLE: "zipline-api-chat-test",
    CHAT_MODEL_PROVIDER: "fake",
    CHAT_MODEL_ID: "fake-1",
  };
  const handle = await createDynamoHandle(env);
  await ensureMainTable(handle.client, handle.table);
  const dal = await createDalFromEnv({ env });
  const chat = await createDynamoChat(runtime, { env, workerId: "w-api-test" });
  const actor = { userId: id("user"), spaceId: id("space") };
  let signedIn: typeof actor | null = actor;
  const started: string[] = [];
  const app = dynamoChatRoutes({
    actorOf: async () => signedIn,
    bots: dal.store(BOT_STORE),
    chats: dal.store(MAIN_CHAT_STORE),
    messages: dal.store(MESSAGE_STORE),
    events: chat.events,
    // The executor Lambda in production; here the turn runs in the same process.
    startRun: async (run) => {
      started.push(run.runId);
      await chat.runTurn(run);
    },
  });
  const call = (path: string, init?: RequestInit) =>
    app.request(path, {
      ...init,
      headers: { "content-type": "application/json", ...init?.headers },
    });
  return { call, started, signOut: () => (signedIn = null) };
}

describe.skipIf(!endpoint)("DynamoDB chat routes", () => {
  it("creates a bot, sends a message, runs it and reads the reply and events", async () => {
    const t = await setup();
    const created = await t.call("/api/chat/bots", {
      method: "POST",
      body: JSON.stringify({ name: "Ada", instructions: "Be brief." }),
    });
    expect(created.status).toBe(201);
    const { bot } = (await created.json()) as { bot: { id: string } };

    const sent = await t.call(`/api/chat/bots/${bot.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", clientNonce: "n1" }),
    });
    expect(sent.status).toBe(200);
    const { runId } = (await sent.json()) as { runId: string };
    expect(t.started).toEqual([runId]);

    const read = await t.call(`/api/chat/bots/${bot.id}/messages`);
    const { messages } = (await read.json()) as { messages: { role: string; text: string }[] };
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "hello"],
      ["bot", "you said: hello"],
    ]);

    const polled = await t.call(`/api/chat/bots/${bot.id}/events?after=0&wait=1`);
    const { events } = (await polled.json()) as { events: { type: string }[] };
    expect(events.length).toBeGreaterThan(0);

    const list = await t.call("/api/chat/bots");
    expect(((await list.json()) as { bots: unknown[] }).bots).toHaveLength(1);

    // A second send with the same nonce replays instead of adding a message.
    const again = await t.call(`/api/chat/bots/${bot.id}/messages`, {
      method: "POST",
      body: JSON.stringify({ text: "hello", clientNonce: "n1" }),
    });
    expect(again.status).toBe(200);
    const after = await t.call(`/api/chat/bots/${bot.id}/messages`);
    expect(((await after.json()) as { messages: unknown[] }).messages).toHaveLength(2);
  });

  it("refuses an anonymous request and another person's bot", async () => {
    const t = await setup();
    const created = await t.call("/api/chat/bots", {
      method: "POST",
      body: JSON.stringify({ name: "Ada" }),
    });
    const { bot } = (await created.json()) as { bot: { id: string } };
    const other = await setup();
    const stranger = await other.call(`/api/chat/bots/${bot.id}/messages`);
    expect(stranger.status).toBe(404);
    t.signOut();
    expect((await t.call("/api/chat/bots")).status).toBe(401);
    expect(
      (await t.call("/api/chat/bots", { method: "POST", body: JSON.stringify({ name: "x" }) }))
        .status,
    ).toBe(401);
  });

  it("validates input", async () => {
    const t = await setup();
    expect(
      (await t.call("/api/chat/bots", { method: "POST", body: JSON.stringify({}) })).status,
    ).toBe(400);
  });
});
