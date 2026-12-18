import { describe, expect, it } from "vitest";
import { createEventBridgeWakeScheduler, wakeScheduleName } from "./eventbridge-scheduler.js";
import { createMemoryWakeScheduler } from "./memory-scheduler.js";
import { createWakeLatencyRecorder, wakeLagMs } from "./wake-latency.js";

function fakeClock() {
  let now = 1_000;
  const timers = new Map<number, { at: number; run: () => void }>();
  let next = 0;
  return {
    now: () => now,
    setTimeout: (run: () => void, ms: number) => {
      timers.set(++next, { at: now + ms, run });
      return next;
    },
    clearTimeout: (handle: unknown) => void timers.delete(handle as number),
    advance(ms: number) {
      now += ms;
      for (const [id, t] of [...timers]) {
        if (t.at <= now) {
          timers.delete(id);
          t.run();
        }
      }
    },
  };
}

describe("memory wake scheduler", () => {
  it("fires a timer once at its time, and a re-scheduled key moves the timer", async () => {
    const clock = fakeClock();
    const fired: string[] = [];
    const scheduler = createMemoryWakeScheduler((e) => void fired.push(e.dueAt), clock);
    await scheduler.schedule({ key: "a", at: new Date(1_500), payload: 1 });
    await scheduler.schedule({ key: "a", at: new Date(2_000), payload: 1 });
    clock.advance(600);
    expect(fired).toEqual([]);
    clock.advance(500);
    expect(fired).toEqual([new Date(2_000).toISOString()]);
    expect(scheduler.pending()).toEqual([]);
  });

  it("does not fire a cancelled timer", async () => {
    const clock = fakeClock();
    const fired: unknown[] = [];
    const scheduler = createMemoryWakeScheduler((e) => void fired.push(e), clock);
    await scheduler.schedule({ key: "a", at: new Date(1_100), payload: 1 });
    await scheduler.cancel("a");
    clock.advance(1_000);
    expect(fired).toEqual([]);
  });
});

describe("eventbridge wake scheduler", () => {
  const options = { targetArn: "arn:target", roleArn: "arn:role", groupName: "g" };

  it("creates a self-deleting one-shot schedule carrying the due time", async () => {
    const calls: Array<{ name: string; input: Record<string, unknown> }> = [];
    const client = {
      send: async (c: { constructor: { name: string }; input: Record<string, unknown> }) => {
        calls.push({ name: c.constructor.name, input: c.input });
        return {};
      },
    };
    await createEventBridgeWakeScheduler({ ...options, client: client as never }).schedule({
      key: "run.continue:r1",
      at: new Date("2026-12-18T10:00:05.900Z"),
      payload: { x: 1 },
    });
    const input = calls[0]?.input as {
      ScheduleExpression: string;
      ActionAfterCompletion: string;
      Target: { Input: string };
    };
    expect(calls[0]?.name).toBe("CreateScheduleCommand");
    expect(input.ScheduleExpression).toBe("at(2026-12-18T10:00:05)");
    expect(input.ActionAfterCompletion).toBe("DELETE");
    expect(JSON.parse(input.Target.Input)).toMatchObject({
      key: "run.continue:r1",
      payload: { x: 1 },
    });
  });

  it("updates on conflict and ignores a missing schedule on cancel", async () => {
    const names: string[] = [];
    const client = {
      send: async (c: { constructor: { name: string } }) => {
        names.push(c.constructor.name);
        if (c.constructor.name === "CreateScheduleCommand")
          throw Object.assign(new Error("x"), { name: "ConflictException" });
        if (c.constructor.name === "DeleteScheduleCommand")
          throw Object.assign(new Error("x"), { name: "ResourceNotFoundException" });
        return {};
      },
    };
    const scheduler = createEventBridgeWakeScheduler({ ...options, client: client as never });
    await scheduler.schedule({ key: "k", at: new Date(), payload: null });
    await scheduler.cancel("k");
    expect(names).toEqual([
      "CreateScheduleCommand",
      "UpdateScheduleCommand",
      "DeleteScheduleCommand",
    ]);
  });

  it("builds valid, stable schedule names from any key", () => {
    const name = wakeScheduleName(`run.continue:${"x".repeat(200)}`, "zl-");
    expect(name).toMatch(/^[0-9a-zA-Z_.-]{1,64}$/);
    expect(wakeScheduleName("a:b")).toBe(wakeScheduleName("a:b"));
    expect(wakeScheduleName("a:b")).not.toBe(wakeScheduleName("a-b"));
  });
});

describe("wake latency", () => {
  it("measures lag and summarises percentiles", () => {
    expect(wakeLagMs({ dueAt: new Date(1_000).toISOString() }, 1_750)).toBe(750);
    const recorder = createWakeLatencyRecorder();
    for (let i = 1; i <= 100; i++) recorder.record(i);
    expect(recorder.summary()).toEqual({ count: 100, p50: 51, p95: 96, max: 100 });
  });
});
