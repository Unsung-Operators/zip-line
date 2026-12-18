import type { BackgroundJobHandlers } from "@rakazo/adapter-kit";
import { describe, expect, it } from "vitest";
import { BusJobQueue } from "./bus-job-queue.js";

type Delivery = { payload: unknown; idempotencyKey: string; receiveCount: number };

/** A bus that delivers on demand, so a test can redeliver or duplicate a message. */
function fakeBus() {
  const published: Array<{ payload: unknown; idempotencyKey: string; groupId?: string }> = [];
  let handler: ((delivery: Delivery) => Promise<void>) | undefined;
  return {
    published,
    deliver: (index: number, receiveCount = 1) => {
      const message = published[index];
      if (!(message && handler)) throw new Error("nothing to deliver");
      return handler({ ...message, receiveCount });
    },
    bus: {
      publish: async (
        _topic: string,
        payload: unknown,
        _attributes?: Record<string, string>,
        options?: { idempotencyKey?: string; groupId?: string },
      ) =>
        void published.push({ payload, idempotencyKey: options?.idempotencyKey ?? "", ...options }),
      subscribe: async (_queue: string, _options: unknown, next: typeof handler) => {
        handler = next;
        return {
          stop: async () => {
            handler = undefined;
          },
        };
      },
    },
  };
}

function setup(fail = false) {
  const { bus, published, deliver } = fakeBus();
  const runs: Array<{ runId: string; attempt?: { number: number; max: number } }> = [];
  const handlers = {
    "run.continue": async (
      payload: { runId: string },
      _execution?: unknown,
      attempt?: { number: number; max: number },
    ) => {
      runs.push({ runId: payload.runId, attempt });
      if (fail) throw new Error("boom");
    },
  } as unknown as BackgroundJobHandlers;
  const queue = new BusJobQueue(bus);
  return { queue, published, deliver, runs, handlers };
}

describe("bus job queue", () => {
  it("publishes an immediate job and runs it when delivered", async () => {
    const { queue, handlers, published, deliver, runs } = setup();
    await queue.start(handlers);
    await queue.enqueue({ name: "run.continue", payload: { runId: "r1" }, queueName: "q" });
    expect(published).toHaveLength(1);
    expect(published[0]?.groupId).toBe("q");
    await deliver(0);
    expect(runs).toEqual([{ runId: "r1", attempt: { number: 1, max: 5 } }]);
  });

  it("drops a duplicate delivery of the same message", async () => {
    const { queue, handlers, deliver, runs } = setup();
    await queue.start(handlers);
    await queue.enqueue({ name: "run.continue", payload: { runId: "r1" } });
    await deliver(0);
    await deliver(0, 2);
    expect(runs).toHaveLength(1);
  });

  it("lets a failure reject so the bus redelivers, and reports the attempt number", async () => {
    const { queue, handlers, deliver, runs } = setup(true);
    await queue.start(handlers);
    await queue.enqueue({ name: "run.continue", payload: { runId: "r1" } });
    await expect(deliver(0)).rejects.toThrow("boom");
    await expect(deliver(0, 2)).rejects.toThrow("boom");
    expect(runs.map((run) => run.attempt?.number)).toEqual([1, 2]);
  });

  it("stops retrying a job once its own attempts are used", async () => {
    const { queue, handlers, deliver, runs } = setup(true);
    await queue.start(handlers);
    await queue.enqueue({ name: "run.continue", payload: { runId: "r1" }, maxAttempts: 1 });
    await expect(deliver(0)).rejects.toThrow("boom");
    await deliver(0, 2);
    expect(runs).toHaveLength(1);
  });

  it("skips a delivery for a job cancelled after it was published", async () => {
    const { queue, handlers, deliver, runs } = setup();
    await queue.start(handlers);
    await queue.enqueue({ name: "run.continue", payload: { runId: "r1" }, replaceKey: "k" });
    await queue.cancel("k");
    await deliver(0);
    expect(runs).toHaveLength(0);
  });

  it("holds a delayed job until it is due", async () => {
    const { queue, published } = setup();
    await queue.enqueue({
      name: "run.continue",
      payload: { runId: "r1" },
      replaceKey: "k",
      availableAt: new Date(Date.now() + 60_000),
    });
    expect(published).toHaveLength(0);
    await queue.close();
  });
});
