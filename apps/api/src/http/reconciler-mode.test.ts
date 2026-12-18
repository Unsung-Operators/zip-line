import type { JobPublisher } from "@rakazo/adapter-kit";
import { createMemoryBus } from "@rakazo/bus";
import { describe, expect, it } from "vitest";
import { createReconcilerMode } from "./reconciler-mode.js";

const jobs = { enqueue: async () => {}, cancel: async () => {} } as unknown as JobPublisher;

function fakeReconciler() {
  const calls = { start: 0, passes: 0 };
  return {
    calls,
    reconciler: {
      start: () => void calls.start++,
      reconcileOnce: async () => void calls.passes++,
    },
  };
}

describe("API reconciler mode", () => {
  it("starts the interval timer by default", async () => {
    const mode = createReconcilerMode(jobs, {});
    const { calls, reconciler } = fakeReconciler();
    await (await mode.start(reconciler)).stop();
    expect(calls).toEqual({ start: 1, passes: 0 });
    expect(mode.jobs).toBe(jobs);
    expect(mode.runSignals).toBeUndefined();
  });

  it("with RECONCILER_MODE=scheduled starts no timer and passes run per trigger", async () => {
    const bus = createMemoryBus();
    const mode = createReconcilerMode(jobs, { RECONCILER_MODE: "scheduled" }, () => bus);
    const { calls, reconciler } = fakeReconciler();
    const running = await mode.start(reconciler);
    expect(calls.start).toBe(0);
    await bus.publish("reconciler.tick", {});
    await mode.runSignals?.runFinished("r1");
    await mode.jobs.enqueue({ name: "history.compact", payload: { threadId: "t" } });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.passes).toBe(3);
    await running.stop();
    await bus.publish("reconciler.tick", {});
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(calls.passes).toBe(3);
  });

  it("rejects an unknown RECONCILER_MODE", () => {
    expect(() => createReconcilerMode(jobs, { RECONCILER_MODE: "x" })).toThrow(/RECONCILER_MODE/);
  });
});
