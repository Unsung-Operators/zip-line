import { flush } from "@rakazo/core/test-async";
import { describe, expect, it } from "vitest";
import { createRunStarter, settleRunDispatches } from "./lambda-run-starter.js";

function setup(env: Record<string, string>) {
  const published: { topic: string; payload: unknown; attributes?: Record<string, string> }[] = [];
  const updates: unknown[] = [];
  const prisma = {
    run: {
      findUnique: async () => ({
        runSize: null,
        thread: { runSize: "2gb" },
        bot: { runSize: "1gb" },
      }),
      update: async (args: unknown) => updates.push(args),
    },
  } as never;
  const starter = createRunStarter(
    {} as never,
    {},
    {
      prisma,
      env,
      bus: () => ({
        publish: async (topic, payload, attributes) => {
          published.push({ topic, payload, attributes });
        },
      }),
    },
  );
  return { starter, published, updates };
}

describe("createRunStarter", () => {
  it("publishes a due run with its resolved size under RUN_EXECUTOR=lambda", async () => {
    const { starter, published, updates } = setup({ RUN_EXECUTOR: "lambda" });
    starter.start("run1");
    await expect.poll(() => published.length).toBe(1);
    expect(published[0]).toMatchObject({
      topic: "bus",
      payload: { runId: "run1" },
      attributes: { kind: "run.continue", size: "2gb" },
    });
    expect(updates).toEqual([{ where: { id: "run1" }, data: { runSize: "2gb" } }]);
  });

  it("waits for a continuation's publish before a function ends", async () => {
    const { starter, published } = setup({ RUN_EXECUTOR: "lambda" });
    starter.start("run1");
    expect(published).toEqual([]);
    await settleRunDispatches(starter);
    expect(published).toHaveLength(1);
  });

  it("leaves a run due later to the scheduler", async () => {
    const { starter, published } = setup({ RUN_EXECUTOR: "lambda" });
    starter.start("run1", new Date(Date.now() + 60_000));
    await flush();
    expect(published).toEqual([]);
  });

  it("keeps the in-process starter by default", () => {
    const { starter } = setup({});
    expect(starter.constructor.name).toBe("RunStarter");
  });
});
