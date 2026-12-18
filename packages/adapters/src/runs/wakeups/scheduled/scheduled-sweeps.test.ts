import { describe, expect, it, vi } from "vitest";
import {
  SWEEP_TRIGGER_TOPIC,
  subscribeSweepTrigger,
  sweepTimersEnabled,
} from "./scheduled-sweeps.js";

describe("sweep mode", () => {
  it("keeps the in-process timers by default", () => {
    expect(sweepTimersEnabled({})).toBe(true);
    expect(sweepTimersEnabled({ SWEEP_MODE: " Interval " })).toBe(true);
  });

  it("turns them off for scheduled and rejects anything else", () => {
    expect(sweepTimersEnabled({ SWEEP_MODE: "scheduled" })).toBe(false);
    expect(() => sweepTimersEnabled({ SWEEP_MODE: "cron" })).toThrow(/SWEEP_MODE/);
  });
});

describe("sweep trigger", () => {
  function fakeBus() {
    const handlers = new Map<string, { topic: string; handler: () => Promise<void> }>();
    const stopped: string[] = [];
    return {
      handlers,
      stopped,
      bus: {
        subscribe: async (queue: string, o: { topic: string }, handler: () => Promise<void>) => {
          handlers.set(queue, { topic: o.topic, handler });
          return { stop: async () => void stopped.push(queue) };
        },
      },
    };
  }

  it("runs the sweep once per trigger message and never on its own", async () => {
    const { bus, handlers } = fakeBus();
    const sweep = vi.fn(async () => {});
    subscribeSweepTrigger(bus, "referral-emails", sweep);
    await Promise.resolve();
    expect(sweep).not.toHaveBeenCalled();
    const entry = handlers.get("sweep-referral-emails");
    expect(entry?.topic).toBe(SWEEP_TRIGGER_TOPIC);
    await entry?.handler();
    expect(sweep).toHaveBeenCalledTimes(1);
  });

  it("lets a failed sweep reject so the bus redelivers", async () => {
    const { bus, handlers } = fakeBus();
    subscribeSweepTrigger(bus, "x", async () => {
      throw new Error("db down");
    });
    await Promise.resolve();
    await expect(handlers.get("sweep-x")?.handler()).rejects.toThrow("db down");
  });

  it("aborts a running sweep and unsubscribes on stop", async () => {
    const { bus, handlers, stopped } = fakeBus();
    let seen: AbortSignal | undefined;
    const stop = subscribeSweepTrigger(bus, "y", async (signal) => {
      seen = signal;
    });
    await Promise.resolve();
    await handlers.get("sweep-y")?.handler();
    await stop();
    expect(seen?.aborted).toBe(true);
    expect(stopped).toEqual(["sweep-y"]);
  });
});
