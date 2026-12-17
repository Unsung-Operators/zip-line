import { describe, expect, it } from "vitest";
import { createBusFromEnv } from "./index.js";
import { createMemoryBus } from "./memory-driver.js";

describe("memory bus", () => {
  it("delivers a published message to every subscribed queue", async () => {
    const bus = createMemoryBus();
    const a: unknown[] = [];
    const b: unknown[] = [];
    await bus.subscribe("a", { topic: "runs" }, async (m) => void a.push(m.payload));
    await bus.subscribe("b", { topic: "runs" }, async (m) => void b.push(m.payload));
    await bus.publish("runs", { n: 1 });
    await bus.idle();
    expect(a).toEqual([{ n: 1 }]);
    expect(b).toEqual([{ n: 1 }]);
  });

  it("filters by message attributes and ignores other topics", async () => {
    const bus = createMemoryBus();
    const got: string[] = [];
    await bus.subscribe(
      "q",
      { topic: "runs", filter: { kind: ["a", "b"] } },
      async (m) => void got.push(m.attributes.kind ?? ""),
    );
    await bus.publish("runs", 1, { kind: "a" });
    await bus.publish("runs", 2, { kind: "c" });
    await bus.publish("runs", 3, {});
    await bus.publish("other", 4, { kind: "a" });
    await bus.publish("runs", 5, { kind: "b" });
    await bus.idle();
    expect(got).toEqual(["a", "b"]);
  });

  it("redelivers a failing handler with a rising receive count", async () => {
    const bus = createMemoryBus();
    const counts: number[] = [];
    await bus.subscribe("q", { topic: "t" }, async (m) => {
      counts.push(m.receiveCount);
      if (m.receiveCount < 3) throw new Error("boom");
    });
    await bus.publish("t", "x");
    await bus.idle();
    expect(counts).toEqual([1, 2, 3]);
    expect(bus.deadLetters("q")).toEqual([]);
  });

  it("moves a message to the dead-letter queue after maxReceives", async () => {
    const bus = createMemoryBus();
    let calls = 0;
    await bus.subscribe("q", { topic: "t", maxReceives: 2 }, async () => {
      calls += 1;
      throw new Error("nope");
    });
    await bus.publish("t", "x", {}, { idempotencyKey: "k" });
    await bus.idle();
    expect(calls).toBe(2);
    expect(bus.deadLetters("q").map((m) => m.idempotencyKey)).toEqual(["k"]);
  });

  it("deduplicates by idempotency key on FIFO queues and keeps group order", async () => {
    const bus = createMemoryBus();
    const seen: unknown[] = [];
    await bus.subscribe(
      "q",
      { topic: "t", fifo: true },
      async (m) => void seen.push([m.groupId, m.payload]),
    );
    await bus.publish("t", 1, {}, { idempotencyKey: "a", groupId: "thread" });
    await bus.publish("t", 1, {}, { idempotencyKey: "a", groupId: "thread" });
    await bus.publish("t", 2, {}, { idempotencyKey: "b", groupId: "thread" });
    await bus.idle();
    expect(seen).toEqual([
      ["thread", 1],
      ["thread", 2],
    ]);
  });

  it("stops delivering after the subscription stops", async () => {
    const bus = createMemoryBus();
    let calls = 0;
    const sub = await bus.subscribe("q", { topic: "t" }, async () => {
      calls += 1;
    });
    await sub.stop();
    await bus.publish("t", 1);
    await bus.idle();
    expect(calls).toBe(0);
  });
});

describe("createBusFromEnv", () => {
  it("defaults to the memory driver", () => {
    expect(createBusFromEnv({})).toBeDefined();
  });
  it("rejects an unknown driver and a missing payload bucket", () => {
    expect(() => createBusFromEnv({ BUS_DRIVER: "kafka" })).toThrow(/Unknown BUS_DRIVER/);
    expect(() => createBusFromEnv({ BUS_DRIVER: "aws" })).toThrow(/BUS_PAYLOAD_BUCKET/);
  });
});
