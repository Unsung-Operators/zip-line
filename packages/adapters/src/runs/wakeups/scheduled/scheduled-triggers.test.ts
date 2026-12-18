import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import {
  createReconcilerTriggers,
  createTriggerJobPublisher,
  isTriggerWake,
  triggerFromWake,
  withReconcilerTriggers,
} from "./scheduled-triggers.js";

function setup(options: { scheduler?: boolean; now?: () => number; fail?: boolean } = {}) {
  const published: { topic: string; payload: unknown }[] = [];
  const timers = new Map<string, { at: Date; payload: unknown }>();
  const errors: string[] = [];
  const bus = {
    publish: async (topic: string, payload: unknown) => {
      if (options.fail) throw new Error("sns down");
      published.push({ topic, payload });
    },
  };
  const scheduler = options.scheduler
    ? {
        schedule: async (t: { key: string; at: Date; payload: unknown }) =>
          void timers.set(t.key, { at: t.at, payload: t.payload }),
        cancel: async (key: string) => void timers.delete(key),
      }
    : undefined;
  const triggers = createReconcilerTriggers(bus, {
    scheduler,
    now: options.now,
    onError: (what) => void errors.push(what),
  });
  return { published, timers, errors, triggers };
}

describe("reconciler trigger publishers", () => {
  it("publishes run.finished with the run id", async () => {
    const { triggers, published } = setup();
    await triggers.runFinished("r1");
    expect(published).toEqual([{ topic: "run.finished", payload: { runId: "r1" } }]);
  });

  it("coalesces job.enqueued within the throttle window", async () => {
    let now = 1_000;
    const { triggers, published } = setup({ now: () => now });
    await triggers.jobEnqueued();
    now += 500;
    await triggers.jobEnqueued();
    now += 2_000;
    await triggers.jobEnqueued();
    expect(published.map((p) => p.topic)).toEqual(["job.enqueued", "job.enqueued"]);
  });

  it("arms a lease timer past the expiry, moves it on renewal and clears it", async () => {
    const { triggers, timers } = setup({ scheduler: true });
    await triggers.leaseArmed("r1", new Date("2026-12-18T00:05:00Z"));
    expect(timers.get("run.lease-expired:r1")?.at.toISOString()).toBe("2026-12-18T00:05:01.000Z");
    await triggers.leaseArmed("r1", new Date("2026-12-18T00:10:00Z"));
    expect(timers.size).toBe(1);
    expect(timers.get("run.lease-expired:r1")?.at.toISOString()).toBe("2026-12-18T00:10:01.000Z");
    await triggers.leaseCleared("r1");
    expect(timers.size).toBe(0);
  });

  it("publishes run.lease-expired when the lease timer fires", async () => {
    const { triggers, timers, published } = setup({ scheduler: true });
    await triggers.leaseArmed("r1", new Date("2026-12-18T00:05:00Z"));
    const payload = timers.get("run.lease-expired:r1")?.payload;
    expect(isTriggerWake(payload)).toBe(true);
    await triggerFromWake(triggers)({ payload });
    expect(published).toEqual([{ topic: "run.lease-expired", payload: { runId: "r1" } }]);
    await expect(triggerFromWake(triggers)({ payload: { name: "run.continue" } })).rejects.toThrow(
      /unknown trigger/,
    );
  });

  it("does nothing for leases without a scheduler", async () => {
    const { triggers, timers, published } = setup();
    await triggers.leaseArmed("r1", new Date());
    await triggers.leaseCleared("r1");
    expect(timers.size + published.length).toBe(0);
  });

  it("reports a failed publish instead of throwing", async () => {
    const { triggers, errors } = setup({ fail: true });
    await triggers.runFinished("r1");
    await triggers.jobEnqueued();
    expect(errors).toEqual(["run.finished", "job.enqueued"]);
  });
});

describe("trigger job publisher", () => {
  it("signals job.enqueued after the job is stored, and wires from one call", async () => {
    const order: string[] = [];
    const inner = {
      enqueue: async (job: BackgroundJob) => void order.push(`enqueue:${job.name}`),
      cancel: async (key: string) => void order.push(`cancel:${key}`),
    } as unknown as JobPublisher;
    const published: string[] = [];
    const { jobs, runSignals } = withReconcilerTriggers(inner, {
      bus: { publish: async (topic) => void published.push(topic) },
    });
    await jobs.enqueue({ name: "history.compact", payload: { threadId: "t" } });
    await jobs.cancel("k");
    await runSignals.runFinished("r");
    expect(order).toEqual(["enqueue:history.compact", "cancel:k"]);
    expect(published).toEqual(["job.enqueued", "run.finished"]);
  });

  it("does not signal when the enqueue fails", async () => {
    const inner = {
      enqueue: async () => {
        throw new Error("db down");
      },
    } as unknown as JobPublisher;
    let signalled = 0;
    const jobs = createTriggerJobPublisher(inner, { jobEnqueued: async () => void signalled++ });
    await expect(
      jobs.enqueue({ name: "history.compact", payload: { threadId: "t" } }),
    ).rejects.toThrow("db down");
    expect(signalled).toBe(0);
  });
});
