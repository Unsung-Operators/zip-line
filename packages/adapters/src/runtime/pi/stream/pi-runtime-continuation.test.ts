import type { AssistantMessage, Context, Model, ToolCall } from "@earendil-works/pi-ai";
import { AssistantMessageEventStream } from "@earendil-works/pi-ai/utils/event-stream";
import type { AgentRunRequest, AgentRuntimeEvent } from "@rakazo/adapter-kit";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { builtinAgentTools } from "../../../tools/builtin.tool-definition.js";

const fake = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@earendil-works/pi-ai/providers/all", () => ({
  builtinModels: () => ({
    getModel: (provider: string, id: string) => ({
      provider,
      id,
      name: id,
      api: "openai-completions",
      baseUrl: "https://models.invalid/v1",
      reasoning: false,
      input: ["text", "image"],
      contextWindow: 32768,
      maxTokens: 4096,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    }),
    streamSimple: (...args: unknown[]) => fake.stream(...args),
  }),
}));
vi.mock("../models/pi-local-provider.js", () => ({
  registerLocalProvider: (models: unknown) => models,
}));
vi.mock("../models/pi-openai-compatible-provider.js", () => ({
  OPENAI_COMPATIBLE_PROVIDER_ID: "openai-compatible",
  registerOpenAiCompatibleCatalog: (models: unknown) => models,
  registerOpenAiCompatibleRuntime: (models: unknown) => models,
}));

import { PiAgentRuntime } from "../pi-runtime.js";

/**
 * Each model call answers with the next step: a call to list_files at `path`, a question for
 * "ask", or the reply.
 */
function script(steps: Array<string | undefined>) {
  fake.stream.mockImplementation((target: Model<"openai-completions">) => {
    if (steps.length === 0) throw new Error("Unexpected model call");
    const path = steps.shift();
    const call: Pick<ToolCall, "name" | "arguments"> =
      path === "ask"
        ? { name: "ask_user", arguments: { question: "Which plan?", options: ["Basic", "Pro"] } }
        : { name: "list_files", arguments: { path: path ?? "" } };
    const message: AssistantMessage = {
      role: "assistant",
      api: target.api,
      provider: target.provider,
      model: target.id,
      content: path
        ? [{ type: "toolCall", id: `call-${path}`, ...call }]
        : [{ type: "text", text: "Done." }],
      stopReason: path ? "toolUse" : "stop",
      timestamp: 1,
      usage: {
        input: 4,
        output: 2,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 6,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
    };
    const stream = new AssistantMessageEventStream();
    stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
    stream.end(message);
    return stream;
  });
}

function request(overrides: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return {
    botId: "bot",
    threadId: "thread",
    runId: "continuation-run",
    prompt: "Look through the folders",
    instructions: "",
    history: [],
    tools: builtinAgentTools.filter((tool) => tool.name === "list_files"),
    model: { provider: "test", id: "main", apiKey: "fake-key" },
    executeTool: vi.fn(async (_name: string, args: Record<string, unknown>) => ({
      entries: [`${args.path}/file.txt`],
    })),
    ...overrides,
  };
}

/** One invocation: the executor hands the run back whenever the turn yields. */
async function invoke(input: AgentRunRequest) {
  const events: AgentRuntimeEvent[] = [];
  for await (const event of new PiAgentRuntime().run(input, {})) {
    events.push(event);
    if (event.type === "yielded") event.answer(true);
  }
  return events;
}

const paths = (input: AgentRunRequest) =>
  vi.mocked(input.executeTool!).mock.calls.map(([, args]) => args.path);

beforeEach(() => {
  fake.stream.mockReset();
});

describe("run continuation across invocations", () => {
  it("a forced low timeout gives several continuations and the uninterrupted result", async () => {
    script(["a", "b", "c", undefined]);
    const seen: unknown[] = [];
    let turnCheckpoint: string | undefined;
    let finished: AgentRuntimeEvent | undefined;
    let continuations = 0;
    for (let guard = 0; guard < 10 && !finished; guard++) {
      // The deadline has already passed at the start of every invocation.
      const input = request({ yieldSignal: AbortSignal.abort(), turnCheckpoint });
      const events = await invoke(input);
      seen.push(...paths(input));
      const yielded = events.find((event) => event.type === "yielded");
      if (yielded?.type === "yielded") {
        continuations++;
        turnCheckpoint = yielded.checkpoint;
      } else {
        finished = events.at(-1);
      }
    }
    // One step per invocation, none repeated, and the same end as one long invocation.
    expect(continuations).toBe(3);
    expect(seen).toEqual(["a", "b", "c"]);
    expect(fake.stream).toHaveBeenCalledTimes(4);
    expect(finished).toEqual({ type: "done", text: "Done." });
  });

  it("holds a tool for a larger machine, and the model repeats it after the hand-back", async () => {
    script(["a", "b", "b2", undefined]);
    const moving = new AbortController();
    let held = false;
    const first: AgentRunRequest = request({
      yieldSignal: moving.signal,
      holdTool: (name) => {
        if (name !== "list_files" || held || paths(first).length === 0) return undefined;
        held = true;
        moving.abort();
        return "Not run: moving to a larger machine.";
      },
    });
    const events = await invoke(first);
    const yielded = events.find((event) => event.type === "yielded");
    expect(yielded).toBeDefined();
    // The first call ran; the second was held and never reached the tool.
    expect(paths(first)).toEqual(["a"]);
    const afterHold = fake.stream.mock.calls.length;
    expect(afterHold).toBe(2);

    const second = request({
      turnCheckpoint: yielded?.type === "yielded" ? yielded.checkpoint : undefined,
    });
    const resumed = await invoke(second);
    // The model saw the hold text as the result, called again, and now the tool runs.
    const context = fake.stream.mock.calls[2]![1] as Context;
    expect(JSON.stringify(context.messages.at(-1))).toContain("moving to a larger machine");
    expect(paths(second)).toEqual(["b2"]);
    expect(resumed.at(-1)).toEqual({ type: "done", text: "Done." });
  });
});
