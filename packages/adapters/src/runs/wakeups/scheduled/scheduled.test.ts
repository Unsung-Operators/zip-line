import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { createTimerJobPublisher, jobFromWake } from "./scheduled-job-publisher.js";
import {
  RECONCILE_TRIGGER_TOPICS,
  reconcilerTimersEnabled,
  subscribeReconcilerTriggers,
} from "./scheduled-reconciler.js";

function setup() {
  const enqueued: BackgroundJob[] = [];
  const cancelled: string[] = [];
  const timers = new Map<string, { at: Date; payload: unknown }>();
  const inner = {
    enqueue: async (job: BackgroundJob) => void enqueued.push(job),
    cancel: async (key: string) => void cancelled.push(key),
  } as unknown as JobPublisher;
  const scheduler = {
    schedule: async (t: { key: string; at: Date; payload: unknown }) =>
      void timers.set(t.key, { at: t.at, payload: t.payload }),
    cancel: async (key: string) => void timers.delete(key),
  };
  const now = new Date("2026-12-18T00:00:00Z");
  return {
    enqueued,
    cancelled,
    timers,
    publisher: createTimerJobPublisher(inner, scheduler, () => now),
  };
}

describe("timer job publisher", () => {
  it("holds a future keyed run wakeup as a timer and enqueues it when the timer fires", async () => {
    const { publisher, enqueued, timers } = setup();
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "r1" },
      replaceKey: "run:r1",
      availableAt: new Date("2026-12-18T00:10:00Z"),
    });
    expect(enqueued).toEqual([]);
    const timer = timers.get("run:r1");
    expect(timer?.at.toISOString()).toBe("2026-12-18T00:10:00.000Z");
    await jobFromWake({ enqueue: async (j) => void enqueued.push(j) })({ payload: timer?.payload });
    expect(enqueued).toEqual([
      { name: "run.continue", payload: { runId: "r1" }, replaceKey: "run:r1" },
    ]);
  });

  it("passes due, unkeyed and other jobs through, and cancel clears both", async () => {
    const { publisher, enqueued, cancelled, timers } = setup();
    const due = new Date("2026-12-17T00:00:00Z");
    await publisher.enqueue({
      name: "run.continue",
      payload: { runId: "a" },
      replaceKey: "k",
      availableAt: due,
    });
    await publisher.enqueue({ name: "run.continue", payload: { runId: "b" } });
    await publisher.enqueue({
      name: "history.compact",
      payload: { threadId: "t" },
      replaceKey: "h",
      availableAt: new Date("2027-01-01T00:00:00Z"),
    });
    expect(enqueued).toHaveLength(3);
    timers.set("k", { at: due, payload: null });
    await publisher.cancel("k");
    expect(timers.size).toBe(0);
    expect(cancelled).toEqual(["k"]);
  });
});

describe("scheduled reconciler", () => {
  it("keeps the interval unless RECONCILER_MODE=scheduled", () => {
    expect(reconcilerTimersEnabled({})).toBe(true);
    expect(reconcilerTimersEnabled({ RECONCILER_MODE: "scheduled" })).toBe(false);
    expect(() => reconcilerTimersEnabled({ RECONCILER_MODE: "x" })).toThrow(/RECONCILER_MODE/);
  });

  it("runs a pass for each trigger topic message and stops every subscription", async () => {
    const handlers = new Map<string, () => Promise<void>>();
    let stopped = 0;
    const bus = {
      subscribe: async (_queue: string, o: { topic: string }, h: () => Promise<void>) => {
        handlers.set(o.topic, h);
        return { stop: async () => void stopped++ };
      },
    };
    let passes = 0;
    const subscription = await subscribeReconcilerTriggers(bus, async () => void passes++);
    expect([...handlers.keys()]).toEqual([...RECONCILE_TRIGGER_TOPICS]);
    await handlers.get("run.finished")?.();
    await handlers.get("reconciler.tick")?.();
    expect(passes).toBe(2);
    await subscription.stop();
    expect(stopped).toBe(RECONCILE_TRIGGER_TOPICS.length);
  });
});
