import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { ComputerLeaseStore } from "../computers/computer-lease-store.js";

type LeaseFixture = {
  store: ComputerLeaseStore;
  /** A fresh computer id (Postgres needs a real computer row for the foreign key). */
  newComputerId: () => Promise<string>;
  cleanup?: () => Promise<void>;
};

const T0 = Date.UTC(2026, 0, 1, 12, 0, 0, 0);
const at = (offsetMs: number) => new Date(T0 + offsetMs);
const fresh = (label: string) => `${label}-${randomUUID()}`;

/** The behaviour every `ComputerLeaseStore` backend must have. */
export function describeComputerLeaseContract(
  name: string,
  setup: () => Promise<LeaseFixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ComputerLeaseStore contract: ${name}`, () => {
    async function withStore(test: (f: LeaseFixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const take = (
      store: ComputerLeaseStore,
      input: { computerId: string; botId: string; runId: string },
      over: { now?: number; ttl?: number; reclaimOwnRun?: boolean; firstFence?: number } = {},
    ) =>
      store.acquire({
        ...input,
        now: at(over.now ?? 0),
        expiresAt: at((over.now ?? 0) + (over.ttl ?? 60_000)),
        reclaimOwnRun: over.reclaimOwnRun ?? false,
        firstFence: over.firstFence ?? 1,
      });

    it("creates a lease at the first fence and reads it back", () =>
      withStore(async ({ store, newComputerId }) => {
        const ids = { computerId: await newComputerId(), botId: fresh("bot"), runId: fresh("run") };
        expect(await store.get(ids.computerId, ids.botId)).toBeUndefined();
        expect(await take(store, ids, { firstFence: 7 })).toBe(7);
        expect(await store.get(ids.computerId, ids.botId)).toMatchObject({
          ...ids,
          fence: 7,
          expiresAt: at(60_000),
        });
      }));

    it("refuses a live lease held by another run and takes an expired one with a higher fence", () =>
      withStore(async ({ store, newComputerId }) => {
        const computerId = await newComputerId();
        const botId = fresh("bot");
        const first = { computerId, botId, runId: fresh("run") };
        const second = { computerId, botId, runId: fresh("run") };
        expect(await take(store, first)).toBe(1);
        expect(await take(store, second, { now: 1_000 })).toBeUndefined();
        expect(await take(store, first, { now: 1_000 })).toBeUndefined();
        expect(await take(store, second, { now: 60_000 })).toBe(2);
        expect((await store.get(computerId, botId))?.runId).toBe(second.runId);
      }));

    it("lets a run reclaim its own live lease only when asked", () =>
      withStore(async ({ store, newComputerId }) => {
        const ids = { computerId: await newComputerId(), botId: fresh("bot"), runId: fresh("run") };
        expect(await take(store, ids)).toBe(1);
        expect(await take(store, ids, { now: 1_000 })).toBeUndefined();
        expect(await take(store, ids, { now: 1_000, reclaimOwnRun: true })).toBe(2);
      }));

    it("keeps one lease per bot on a computer and several bots side by side", () =>
      withStore(async ({ store, newComputerId }) => {
        const computerId = await newComputerId();
        const botA = fresh("bot");
        const botB = fresh("bot");
        const runA = fresh("run");
        const runB = fresh("run");
        await take(store, { computerId, botId: botA, runId: runA });
        await take(store, { computerId, botId: botB, runId: runB });
        const all = await store.list({ computerId });
        expect(all.map((lease) => lease.botId).sort()).toEqual([botA, botB].sort());
        expect(await store.list({ computerId, exceptBotId: botA })).toHaveLength(1);
        expect(await store.list({ computerId, exceptRunId: runA, botIds: [botB] })).toHaveLength(1);
        expect(await store.list({ computerId, liveAt: at(60_000) })).toEqual([]);
      }));

    it("finds leases by bot and by run, live or not", () =>
      withStore(async ({ store, newComputerId }) => {
        const computerA = await newComputerId();
        const computerB = await newComputerId();
        const botId = fresh("bot");
        const runA = fresh("run");
        const runB = fresh("run");
        await take(store, { computerId: computerA, botId, runId: runA });
        await take(store, { computerId: computerB, botId, runId: runB }, { ttl: 1_000 });
        const byBot = await store.list({ botIds: [botId] });
        expect(byBot.map((lease) => lease.computerId).sort()).toEqual(
          [computerA, computerB].sort(),
        );
        expect(await store.list({ botIds: [botId], liveAt: at(5_000) })).toHaveLength(1);
        expect((await store.list({ runIds: [runB, "missing"] })).map((l) => l.computerId)).toEqual([
          computerB,
        ]);
        await expect(store.list({})).rejects.toThrow();
      }));

    it("moves the by-run lookup when a lease passes to another run", () =>
      withStore(async ({ store, newComputerId }) => {
        const computerId = await newComputerId();
        const botId = fresh("bot");
        const old = fresh("run");
        const next = fresh("run");
        await take(store, { computerId, botId, runId: old });
        await take(store, { computerId, botId, runId: next }, { now: 61_000 });
        expect(await store.list({ runIds: [old] })).toEqual([]);
        expect(await store.list({ runIds: [next] })).toHaveLength(1);
      }));

    it("extends only the live lease its holder still owns", () =>
      withStore(async ({ store, newComputerId }) => {
        const ids = { computerId: await newComputerId(), botId: fresh("bot"), runId: fresh("run") };
        const fence = await take(store, ids);
        const holder = { ...ids, fence: fence! };
        expect(await store.extend(holder, at(1_000), at(120_000))).toBe(true);
        expect((await store.get(ids.computerId, ids.botId))?.expiresAt).toEqual(at(120_000));
        expect(await store.extend({ ...holder, fence: holder.fence + 1 }, at(1_000), at(9))).toBe(
          false,
        );
        expect(await store.extend({ ...holder, runId: fresh("run") }, at(1_000), at(9))).toBe(
          false,
        );
        expect(await store.extend(holder, at(120_000), at(240_000))).toBe(false);
      }));

    it("expires leases in place so the next fence keeps counting", () =>
      withStore(async ({ store, newComputerId }) => {
        const ids = { computerId: await newComputerId(), botId: fresh("bot"), runId: fresh("run") };
        expect(await take(store, ids)).toBe(1);
        expect(await store.expire({ runIds: [ids.runId] })).toBe(1);
        expect(await store.expire({ runIds: [ids.runId] })).toBe(0);
        expect((await store.get(ids.computerId, ids.botId))?.expiresAt.getTime()).toBe(0);
        expect(await take(store, { ...ids, runId: fresh("run") }, { now: 1_000 })).toBe(2);
        expect(await store.expire({ computerId: ids.computerId, botIds: [fresh("bot")] })).toBe(0);
      }));

    it("deletes every lease of the given bots and no others", () =>
      withStore(async ({ store, newComputerId }) => {
        const computerId = await newComputerId();
        const gone = fresh("bot");
        const kept = fresh("bot");
        const goneRun = fresh("run");
        await take(store, { computerId, botId: gone, runId: goneRun });
        await take(store, { computerId, botId: kept, runId: fresh("run") });
        await store.deleteForBots([gone]);
        expect(await store.get(computerId, gone)).toBeUndefined();
        expect(await store.list({ runIds: [goneRun] })).toEqual([]);
        expect(await store.get(computerId, kept)).toBeDefined();
        expect(await take(store, { computerId, botId: gone, runId: fresh("run") })).toBe(1);
      }));
  });
}
