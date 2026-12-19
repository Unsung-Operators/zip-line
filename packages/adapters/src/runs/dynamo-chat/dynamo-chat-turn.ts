import { randomUUID } from "node:crypto";
import type { AgentRunModel, AgentRunRequest, AgentRuntime } from "@rakazo/adapter-kit";
import type {
  BotRecord,
  BotStore,
  MessageStore,
  RunLeaseStore,
  RunRecord,
  RunRecordStore,
  StoredMessageRecord,
} from "@rakazo/dal";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  createDynamoThreadEvents,
  MESSAGE_STORE,
  RUN_LEASE_STORE,
  RUN_RECORD_STORE,
} from "@rakazo/dal";
import type { ThreadEvents } from "@rakazo/db";
import { getLogger } from "@rakazo/logging";

const DEFAULT_LEASE_MS = 120_000;
const DEFAULT_HISTORY_LIMIT = 40;
const MAX_ERROR_CHARS = 500;

/** The stores and services one DynamoDB chat turn runs on (D1/D2, epic #1); nothing here is Prisma. */
interface DynamoChatTurnDeps {
  leases: RunLeaseStore;
  runs: RunRecordStore;
  messages: MessageStore;
  bots: BotStore;
  events: ThreadEvents;
  runtime: AgentRuntime;
  /** The model and credential for this bot's turn. */
  resolveModel: (bot: BotRecord, run: RunRecord) => Promise<AgentRunModel>;
  workerId: string;
  leaseMs?: number;
  historyLimit?: number;
  /** Ends the turn early, such as a function about to time out. The run is released as failed. */
  signal?: AbortSignal;
  now?: () => Date;
}

type DynamoChatTurnOutcome =
  | "completed"
  | "failed"
  /** No such run, already finished, or held by another worker. Nothing was written. */
  | "skipped"
  /** The lease was lost mid-turn (cancelled or taken over); the new holder owns the run. */
  | "lost";

function blocksText(blocks: unknown): string {
  if (!Array.isArray(blocks)) return "";
  return blocks
    .map((block) => {
      const b = block as { kind?: string; text?: unknown };
      return b.kind === "text" && typeof b.text === "string" ? b.text : "";
    })
    .filter(Boolean)
    .join("\n\n");
}

/** Oldest first, up to the message that started the run; it is the prompt, not history. */
function chatHistory(
  newestFirst: readonly StoredMessageRecord[],
  sourceMessageId: string | null,
): { prompt: string; history: AgentRunRequest["history"] } {
  const ordered = [...newestFirst].sort((a, b) => a.seq - b.seq);
  const source =
    ordered.find((m) => m.id === sourceMessageId) ??
    [...ordered].reverse().find((m) => m.role === "user");
  const upTo = source ? ordered.filter((m) => m.seq < source.seq) : ordered;
  const history = upTo
    .filter((m) => blocksText(m.blocks) !== "")
    .map((m) => ({
      id: m.id,
      createdAt: m.createdAt.toISOString(),
      role: (m.role === "bot" ? "assistant" : m.role === "system" ? "system" : "user") as
        | "assistant"
        | "system"
        | "user",
      content: blocksText(m.blocks),
    }));
  return { prompt: source ? blocksText(source.blocks) : "", history };
}

/** `<PROVIDER>_API_KEY` from the environment: the DynamoDB deployment has no connection table yet. */
function envModelResolver(
  env: Record<string, string | undefined>,
): DynamoChatTurnDeps["resolveModel"] {
  return async (bot, run) => {
    const provider = run.modelProvider ?? bot.modelProvider ?? env.CHAT_MODEL_PROVIDER;
    const id = run.modelId ?? bot.modelId ?? env.CHAT_MODEL_ID;
    if (!provider || !id) {
      throw new Error(
        "No model: set CHAT_MODEL_PROVIDER and CHAT_MODEL_ID, or pick one on the bot",
      );
    }
    const apiKey = env[`${provider.toUpperCase().replaceAll("-", "_")}_API_KEY`];
    return { provider, id, ...(apiKey ? { apiKey } : {}) };
  };
}

/**
 * Runs one chat turn of a DynamoDB-only deployment: claim the run's lease, answer from the thread's
 * history with the bot's instructions and the model, persist the reply, release the lease. It has
 * no tools, steering, checkpoints or continuations; a turn that needs them is not offered here.
 * Safe to call twice for one run: the second finds it held or finished and writes nothing.
 */
export async function runDynamoChatTurn(
  deps: DynamoChatTurnDeps,
  ref: { spaceId: string; runId: string },
): Promise<DynamoChatTurnOutcome> {
  const log = getLogger();
  const run = await deps.runs.get(ref);
  if (!run || run.status === "completed" || run.status === "failed" || run.status === "cancelled") {
    return "skipped";
  }
  const leaseMs = deps.leaseMs ?? DEFAULT_LEASE_MS;
  const now = deps.now ?? (() => new Date());
  const claim = await deps.leases.claim(ref, { workerId: deps.workerId, now: now(), leaseMs });
  if (!claim) return "skipped";
  const holder = { workerId: deps.workerId, fence: claim.fence };
  if (!(await deps.leases.start(ref, holder))) return "lost";
  await deps.runs.update(ref, { startedAt: now() });

  const lost = new AbortController();
  const heartbeat = setInterval(
    () => {
      deps.leases
        .heartbeat(ref, { ...holder, now: now(), leaseMs })
        .then((alive) => {
          if (!alive) lost.abort();
        })
        .catch((error: unknown) => log.warn("dynamo chat heartbeat failed", { error }));
    },
    Math.max(1000, Math.floor(leaseMs / 3)),
  );
  const signal = AbortSignal.any([lost.signal, ...(deps.signal ? [deps.signal] : [])]);
  const base = {
    spaceId: run.spaceId,
    threadId: run.threadId,
    botId: run.botId,
    runId: run.id,
    taskId: run.taskId,
    attemptId: `${run.id}:${claim.fence}`,
    leaseOwner: deps.workerId,
    leaseFence: claim.fence,
  };
  const lease = { owner: deps.workerId, fence: claim.fence };
  try {
    await deps.events.append({
      spaceId: run.spaceId,
      threadId: run.threadId,
      botId: run.botId,
      type: "run.started",
      payload: {},
      runId: run.id,
      lease,
    });
    const bot = await deps.bots.get({ spaceId: run.spaceId, id: run.botId });
    if (!bot) throw new Error("The bot no longer exists");
    const recent = await deps.messages.listBefore(
      { threadId: run.threadId, spaceId: run.spaceId },
      { limit: deps.historyLimit ?? DEFAULT_HISTORY_LIMIT },
    );
    const { prompt, history } = chatHistory(recent, run.sourceMessageId);
    const model = await deps.resolveModel(bot, run);
    const request: AgentRunRequest = {
      botId: run.botId,
      threadId: run.threadId,
      runId: run.id,
      sourceMessageId: run.sourceMessageId,
      prompt,
      instructions: bot.instructions || `You are ${bot.name}, a helpful assistant.`,
      history,
      tools: [],
      model,
    };
    let reply = "";
    let sawDone = false;
    for await (const event of deps.runtime.run(request, { signal })) {
      if (signal.aborted) break;
      if (event.type === "text") reply += event.text;
      else if (event.type === "turn" && reply) reply += "\n\n";
      else if (event.type === "done") {
        sawDone = true;
        if (!reply && event.text) reply = event.text;
      }
    }
    if (lost.signal.aborted) return "lost";
    if (signal.aborted) throw new Error("The turn was stopped before it finished");
    if (!sawDone && !reply) throw new Error("The model returned no reply");
    const done = await deps.events.finalizeRun({
      ...base,
      outcome: "completed",
      blocks: [{ kind: "text", text: reply }],
    });
    return done ? "completed" : "lost";
  } catch (error) {
    if (lost.signal.aborted) return "lost";
    log.error("dynamo chat turn failed", error, { "run.id": run.id });
    const message = (error instanceof Error ? error.message : String(error)).slice(
      0,
      MAX_ERROR_CHARS,
    );
    const done = await deps.events
      .finalizeRun({ ...base, outcome: "failed", error: message })
      .catch((failure: unknown) => {
        log.error("dynamo chat turn could not record its failure", failure, { "run.id": run.id });
        return false;
      });
    return done ? "failed" : "lost";
  } finally {
    clearInterval(heartbeat);
  }
}

/**
 * The DynamoDB chat turn wired to the stores `DB_BACKEND=dynamodb` selects. `events` is the same
 * `ThreadEvents` the API sends messages through, so both sides share one event log.
 */
export async function createDynamoChat(
  runtime: AgentRuntime,
  options: { env?: Record<string, string | undefined>; workerId?: string } = {},
) {
  const env = options.env ?? process.env;
  const dal = await createDalFromEnv({ env });
  if (dal.backend !== "dynamodb")
    throw new Error("The DynamoDB chat path needs DB_BACKEND=dynamodb");
  const leases = dal.store(RUN_LEASE_STORE);
  const runs = dal.store(RUN_RECORD_STORE);
  const messages = dal.store(MESSAGE_STORE);
  const events = createDynamoThreadEvents({
    handle: await createDynamoHandle(env),
    messages,
    runs,
    leases,
  });
  const deps: DynamoChatTurnDeps = {
    leases,
    runs,
    messages,
    bots: dal.store(BOT_STORE),
    events,
    runtime,
    resolveModel: envModelResolver(env),
    workerId: options.workerId ?? `dynamo-chat-${randomUUID()}`,
  };
  return {
    events,
    runTurn: (ref: { spaceId: string; runId: string }, signal?: AbortSignal) =>
      runDynamoChatTurn({ ...deps, ...(signal ? { signal } : {}) }, ref),
  };
}
