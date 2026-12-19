import type { PrismaClient } from "@rakazo/db";
import { describe, expect, it, vi } from "vitest";
import { RunContinuations } from "./run-continuation.js";

function database(run: { runSize: string | null; thread?: string | null; bot?: string | null }) {
  const update = vi.fn(async () => ({}));
  const prisma = {
    run: {
      findUnique: vi.fn(async () => ({
        runSize: run.runSize,
        thread: { runSize: run.thread ?? null },
        bot: { runSize: run.bot ?? null },
      })),
      update,
    },
  } as unknown as PrismaClient;
  return { prisma, update };
}

const LAMBDA = { RUN_EXECUTOR: "lambda" };

describe("RunContinuations", () => {
  it("has no yield outside an invocation", async () => {
    const { prisma } = database({ runSize: "512mb" });
    expect(await new RunContinuations(prisma, LAMBDA).yieldFor("run")).toBeUndefined();
  });

  it("aborts at 80% of the function timeout, and sooner when Lambda has less left", async () => {
    vi.useFakeTimers();
    try {
      const { prisma } = database({ runSize: "512mb" });
      const continuations = new RunContinuations(prisma, LAMBDA);
      continuations.beginInvocation(15 * 60_000);
      const fresh = await continuations.yieldFor("run");
      await vi.advanceTimersByTimeAsync(12 * 60_000 - 1);
      expect(fresh?.signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(fresh?.signal.aborted).toBe(true);

      // A later message in a batch that has 5 minutes left yields after 2 of them.
      continuations.beginInvocation(5 * 60_000);
      const late = await continuations.yieldFor("run");
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      expect(late?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("honours the threshold and timeout settings", async () => {
    vi.useFakeTimers();
    try {
      const { prisma } = database({ runSize: "512mb" });
      const continuations = new RunContinuations(prisma, {
        ...LAMBDA,
        RUN_FUNCTION_TIMEOUT_MS: "10000",
        RUN_CONTINUE_AT: "0.5",
      });
      continuations.beginInvocation(10_000);
      const forced = await continuations.yieldFor("run");
      await vi.advanceTimersByTimeAsync(5_000);
      expect(forced?.signal.aborted).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it("holds the first work tool of a small run once, then moves the run to the work tier", async () => {
    const { prisma, update } = database({ runSize: "512mb" });
    const continuations = new RunContinuations(prisma, LAMBDA);
    continuations.beginInvocation(900_000);
    const turn = await continuations.yieldFor("run");
    expect(turn?.holdTool("read_file")).toBeUndefined();
    expect(turn?.signal.aborted).toBe(false);
    expect(turn?.holdTool("shell")).toContain("larger machine");
    expect(turn?.signal.aborted).toBe(true);
    // If the hand-back fails the turn goes on here, and the tool runs.
    expect(turn?.holdTool("shell")).toBeUndefined();

    await continuations.handingBack("run");
    expect(update).toHaveBeenCalledWith({ where: { id: "run" }, data: { runSize: "2gb" } });
    update.mockClear();
    await continuations.handingBack("run");
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    ["a manual thread size", { runSize: "512mb", thread: "1gb" }, LAMBDA],
    ["a manual bot size", { runSize: "512mb", bot: "1gb" }, LAMBDA],
    ["a size that differs from the default", { runSize: "1gb" }, LAMBDA],
    ["a run already on the work tier", { runSize: "2gb" }, LAMBDA],
    ["auto-upsize off", { runSize: "512mb" }, { ...LAMBDA, RUN_AUTO_UPSIZE: "false" }],
    [
      "a default as large as the work tier",
      { runSize: "4gb" },
      { ...LAMBDA, LAMBDA_RUN_SIZE_DEFAULT: "4gb", LAMBDA_RUN_SIZES: "4gb" },
    ],
  ])("never holds a tool for %s", async (_name, run, env) => {
    const { prisma } = database(run);
    const continuations = new RunContinuations(prisma, env);
    continuations.beginInvocation(900_000);
    const turn = await continuations.yieldFor("run");
    expect(turn?.holdTool("shell")).toBeUndefined();
    expect(turn?.signal.aborted).toBe(false);
  });

  it("takes the smallest offered tier above the default when the work tier is not offered", async () => {
    const { prisma, update } = database({ runSize: "512mb" });
    const continuations = new RunContinuations(prisma, {
      ...LAMBDA,
      LAMBDA_RUN_SIZES: "512mb,3gb,8gb",
    });
    continuations.beginInvocation(900_000);
    const turn = await continuations.yieldFor("run");
    turn?.holdTool("write_file");
    await continuations.handingBack("run");
    expect(update).toHaveBeenCalledWith({ where: { id: "run" }, data: { runSize: "3gb" } });
  });
});
