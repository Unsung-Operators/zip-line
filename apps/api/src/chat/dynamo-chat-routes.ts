import type { BotStore, MainChatStore, MessageStore } from "@rakazo/dal";
import { DynamoChatUnsupportedError } from "@rakazo/dal";
import type { ThreadEvents } from "@rakazo/db";
import { Hono } from "hono";

/** Who a request acts as: the signed-in member and the Space the request opened. */
type ChatActor = { userId: string; spaceId: string };

interface DynamoChatRouteDeps {
  /** The session's member, or null for a request with no valid session. */
  actorOf: (request: Request) => Promise<ChatActor | null>;
  bots: BotStore;
  chats: MainChatStore;
  messages: MessageStore;
  events: ThreadEvents;
  /** Hands a started run to its executor; a failed hand-off is logged by the caller and retried by it. */
  startRun: (run: { spaceId: string; runId: string }) => Promise<void>;
}

const MAX_TEXT_CHARS = 20_000;
const MAX_WAIT_SECONDS = 20;
const MAX_NAME_CHARS = 100;

function blockText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((b) => (b as { kind?: string; text?: unknown }).text)
    .filter((t): t is string => typeof t === "string")
    .join("\n\n");
}

/** The request's JSON body, or null when it is not valid JSON (a 400 for the caller, not a failure). */
async function readJson(req: { json(): Promise<unknown> }): Promise<unknown> {
  try {
    return await req.json();
  } catch {
    return null;
  }
}

const text = (value: unknown, max: number) =>
  typeof value === "string" && value.trim() !== "" && value.length <= max ? value : null;

/**
 * The chat path of a DynamoDB-only deployment (D1/D2, epic #1), mounted by the API under
 * `CHAT_STORE_MODE=dal`: list and create bots, send a message to a bot's main chat, read the chat
 * and poll its events. Everything is keyed by the bot, so a thread is always one the caller owns.
 * Steering a run that is still working is refused with 409 until the DynamoDB turn supports it.
 */
export function dynamoChatRoutes(deps: DynamoChatRouteDeps) {
  const app = new Hono<{ Variables: { actor: ChatActor } }>();

  app.use("/api/chat/*", async (c, next) => {
    const actor = await deps.actorOf(c.req.raw);
    if (!actor) return c.json({ error: "unauthorized" }, 401);
    c.set("actor", actor);
    await next();
  });

  async function ownBot(actor: ChatActor, botId: string) {
    const bot = await deps.bots.get({ spaceId: actor.spaceId, id: botId });
    return bot && bot.userId === actor.userId && !bot.archivedAt ? bot : null;
  }

  app.get("/api/chat/bots", async (c) => {
    const actor = c.get("actor");
    const bots = await deps.bots.listForOwner({ spaceId: actor.spaceId, userId: actor.userId });
    return c.json({ bots: bots.map((b) => ({ id: b.id, name: b.name })) });
  });

  app.post("/api/chat/bots", async (c) => {
    const actor = c.get("actor");
    const body = (await readJson(c.req)) as {
      name?: unknown;
      instructions?: unknown;
    } | null;
    const name = text(body?.name, MAX_NAME_CHARS);
    if (!name) return c.json({ error: "name is required" }, 400);
    const instructions = typeof body?.instructions === "string" ? body.instructions : "";
    const bot = await deps.bots.create({
      spaceId: actor.spaceId,
      userId: actor.userId,
      name,
      color: "#6366f1",
      instructions,
    });
    if (!bot) return c.json({ error: "bot not created" }, 409);
    const chat = await deps.chats.createBotChat({
      spaceId: actor.spaceId,
      userId: actor.userId,
      botId: bot.id,
      name: bot.name,
    });
    return c.json({ bot: { id: bot.id, name: bot.name }, threadId: chat.id }, 201);
  });

  app.post("/api/chat/bots/:botId/messages", async (c) => {
    const actor = c.get("actor");
    const bot = await ownBot(actor, c.req.param("botId"));
    if (!bot) return c.json({ error: "not found" }, 404);
    const body = (await readJson(c.req)) as {
      text?: unknown;
      clientNonce?: unknown;
    } | null;
    const message = text(body?.text, MAX_TEXT_CHARS);
    if (!message) return c.json({ error: "text is required" }, 400);
    const clientNonce = text(body?.clientNonce, 200) ?? undefined;
    const threadId = await deps.chats.find(actor.spaceId, { botId: bot.id });
    if (!threadId) return c.json({ error: "not found" }, 404);
    try {
      const sent = await deps.events.sendUserMessage({
        spaceId: actor.spaceId,
        threadId,
        botId: bot.id,
        userId: actor.userId,
        authorUserId: actor.userId,
        blocks: [{ kind: "text", text: message }],
        prompt: message,
        trigger: "user",
        ...(clientNonce ? { clientNonce } : {}),
      });
      // A replay of a send hands the run over again; the executor skips a run it finds finished.
      if (sent.runId) await deps.startRun({ spaceId: actor.spaceId, runId: sent.runId });
      return c.json({ messageId: sent.messageId, runId: sent.runId, threadId });
    } catch (error) {
      if (error instanceof DynamoChatUnsupportedError) {
        return c.json({ error: "run_active", message: error.message }, 409);
      }
      throw error;
    }
  });

  app.get("/api/chat/bots/:botId/messages", async (c) => {
    const actor = c.get("actor");
    const bot = await ownBot(actor, c.req.param("botId"));
    if (!bot) return c.json({ error: "not found" }, 404);
    const threadId = await deps.chats.find(actor.spaceId, { botId: bot.id });
    if (!threadId) return c.json({ error: "not found" }, 404);
    const limit = Math.min(Math.max(Number(c.req.query("limit")) || 50, 1), 100);
    const listed = await deps.messages.listBefore({ threadId, spaceId: actor.spaceId }, { limit });
    return c.json({
      threadId,
      messages: listed
        .sort((a, b) => a.seq - b.seq)
        .map((m) => ({
          id: m.id,
          seq: m.seq,
          role: m.role,
          text: blockText(m.blocks),
          runId: m.runId,
          createdAt: m.createdAt.toISOString(),
        })),
    });
  });

  app.get("/api/chat/bots/:botId/events", async (c) => {
    const actor = c.get("actor");
    const bot = await ownBot(actor, c.req.param("botId"));
    if (!bot) return c.json({ error: "not found" }, 404);
    const threadId = await deps.chats.find(actor.spaceId, { botId: bot.id });
    if (!threadId) return c.json({ error: "not found" }, 404);
    const after = Math.max(Number(c.req.query("after")) || 0, 0);
    const wait = Math.min(Math.max(Number(c.req.query("wait")) || 0, 0), MAX_WAIT_SECONDS);
    // follow() yields a batch back to back, so a short grace after the first event takes the rest.
    const stop = new AbortController();
    const timer = setTimeout(() => stop.abort(), Math.max(wait * 1000, 300));
    const found: Awaited<ReturnType<ThreadEvents["append"]>>[] = [];
    try {
      for await (const event of deps.events.follow(threadId, after, stop.signal)) {
        if (found.length === 0) setTimeout(() => stop.abort(), 100).unref();
        found.push(event);
      }
    } finally {
      clearTimeout(timer);
    }
    return c.json({ threadId, events: found });
  });

  return app;
}
