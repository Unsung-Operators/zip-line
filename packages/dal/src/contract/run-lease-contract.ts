import { describe, expect, it } from "vitest";
import type { NewRun, RunLeaseStore, RunRef } from "../runs/run-lease-store.js";

type Fixture = {
  store: RunLeaseStore;
  /** A run the backend can store: a Postgres row needs real parent rows, DynamoDB needs none. */
  newRun: (overrides?: Partial<Pick<NewRun, "wakeAt">>) => Promise<NewRun>;
  /** A space the runs above do not belong to. */
  otherSpaceId: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `RunLeaseStore` backend must have, including no double claim. */
export function describeRunLeaseContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`RunLeaseStore contract: ${name}`, () => {
    const claim = (store: RunLeaseStore, ref: RunRef, workerId: string, at = new Date()) =>
      store.claim(ref, { workerId, now: at, leaseMs: 60_000 });

    async function withRun(
      test: (f: Fixture, run: NewRun) => Promise<void>,
      overrides?: Partial<Pick<NewRun, "wakeAt">>,
    ) {
      const fixture = await setup();
      try {
        const run = await fixture.newRun(overrides);
        await fixture.store.create(run);
        await test(fixture, run);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("claims a queued run under fence 1 and shows it leased", () =>
      withRun(async ({ store }, run) => {
        await expect(claim(store, run, "w1")).resolves.toEqual({ fence: 1 });
        const state = await store.get(run);
        expect(state).toMatchObject({ status: "leased", leaseOwner: "w1", fence: 1 });
        expect(state?.leaseExpiresAt).toBeInstanceOf(Date);
      }));

    it("lets exactly one of many concurrent claims win", () =>
      withRun(async ({ store }, run) => {
        const results = await Promise.all(
          Array.from({ length: 8 }, (_, i) => claim(store, run, `w${i}`)),
        );
        expect(results.filter((result) => result !== undefined)).toHaveLength(1);
        expect((await store.get(run))?.fence).toBe(1);
      }));

    it("does not claim a run that is still waiting for its wake time", () =>
      withRun(
        async ({ store }, run) => {
          await expect(claim(store, run, "w1")).resolves.toBeUndefined();
          const later = new Date(Date.now() + 120_000);
          await expect(claim(store, run, "w1", later)).resolves.toEqual({ fence: 1 });
        },
        { wakeAt: new Date(Date.now() + 60_000) },
      ));

    it("does not claim a held run, then lets a new worker take it once the lease lapses", () =>
      withRun(async ({ store }, run) => {
        await claim(store, run, "w1");
        await expect(claim(store, run, "w2")).resolves.toBeUndefined();
        const lapsed = new Date(Date.now() + 120_000);
        await expect(claim(store, run, "w2", lapsed)).resolves.toEqual({ fence: 2 });
        expect((await store.get(run))?.leaseOwner).toBe("w2");
      }));

    it("rejects every write from a holder that was taken over", () =>
      withRun(async ({ store }, run) => {
        await claim(store, run, "w1");
        await claim(store, run, "w2", new Date(Date.now() + 120_000));
        const stale = { workerId: "w1", fence: 1 };
        await expect(store.start(run, stale)).resolves.toBe(false);
        await expect(
          store.heartbeat(run, { ...stale, now: new Date(), leaseMs: 60_000 }),
        ).resolves.toBe(false);
        await expect(store.release(run, stale, { status: "completed" })).resolves.toBe(false);
        expect(await store.get(run)).toMatchObject({ status: "leased", leaseOwner: "w2" });
      }));

    it("starts, renews and completes for the holder", () =>
      withRun(async ({ store }, run) => {
        const holder = { workerId: "w1", fence: 1 };
        await claim(store, run, "w1");
        await expect(store.start(run, holder)).resolves.toBe(true);
        await expect(store.start(run, holder)).resolves.toBe(false);
        await expect(
          store.heartbeat(run, { ...holder, now: new Date(), leaseMs: 300_000 }),
        ).resolves.toBe(true);
        await expect(store.release(run, holder, { status: "completed" })).resolves.toBe(true);
        expect(await store.get(run)).toMatchObject({
          status: "completed",
          leaseOwner: null,
          leaseExpiresAt: null,
        });
        await expect(claim(store, run, "w2", new Date(Date.now() + 999_999))).resolves.toBe(
          undefined,
        );
      }));

    it("refuses a heartbeat after the lease lapsed", () =>
      withRun(async ({ store }, run) => {
        await claim(store, run, "w1");
        const late = new Date(Date.now() + 120_000);
        await expect(
          store.heartbeat(run, { workerId: "w1", fence: 1, now: late, leaseMs: 60_000 }),
        ).resolves.toBe(false);
      }));

    it("requeues a released run with a retry time, and the fence keeps rising", () =>
      withRun(async ({ store }, run) => {
        const retryAt = new Date(Date.now() + 60_000);
        await claim(store, run, "w1");
        await expect(
          store.release(run, { workerId: "w1", fence: 1 }, { status: "queued", wakeAt: retryAt }),
        ).resolves.toBe(true);
        const state = await store.get(run);
        expect(state).toMatchObject({ status: "queued", leaseOwner: null });
        expect(state?.wakeAt?.getTime()).toBe(retryAt.getTime());
        await expect(claim(store, run, "w2")).resolves.toBeUndefined();
        await expect(claim(store, run, "w2", new Date(retryAt.getTime() + 1))).resolves.toEqual({
          fence: 2,
        });
      }));

    it("never reaches a run through another space", () =>
      withRun(async ({ store, otherSpaceId }, run) => {
        const foreign = { spaceId: otherSpaceId, runId: run.runId };
        await expect(store.get(foreign)).resolves.toBeUndefined();
        await expect(claim(store, foreign, "w1")).resolves.toBeUndefined();
        expect((await store.get(run))?.status).toBe("queued");
      }));

    it("reads a run's outcome: status, error and lease end", () =>
      withRun(async ({ store }, run) => {
        await expect(store.getOutcome(run)).resolves.toEqual({
          status: "queued",
          error: null,
          leaseExpiresAt: null,
        });
        await claim(store, run, "w1");
        const leased = await store.getOutcome(run);
        expect(leased?.status).toBe("leased");
        expect(leased?.leaseExpiresAt).toBeInstanceOf(Date);
      }));

    it("cancels an unfinished run once, with or without a system reason", () =>
      withRun(async ({ store }, run) => {
        await claim(store, run, "w1");
        await expect(store.cancel(run)).resolves.toBe(true);
        await expect(store.getOutcome(run)).resolves.toEqual({
          status: "cancelled",
          error: null,
          leaseExpiresAt: null,
        });
        await expect(store.cancel(run, { error: "late" })).resolves.toBe(false);
        // The holder's lease is gone with the run.
        await expect(
          store.heartbeat(run, { workerId: "w1", fence: 1, now: new Date(), leaseMs: 60_000 }),
        ).resolves.toBe(false);
      }));

    it("records why the system cancelled a run", () =>
      withRun(async ({ store }, run) => {
        await expect(store.cancel(run, { error: "stuck" })).resolves.toBe(true);
        expect((await store.getOutcome(run))?.error).toBe("stuck");
        await expect(store.cancel(run)).resolves.toBe(false);
      }));

    it("does not cancel a finished run, or one in another space", () =>
      withRun(async ({ store, otherSpaceId }, run) => {
        await claim(store, run, "w1");
        await expect(
          store.release(run, { workerId: "w1", fence: 1 }, { status: "completed" }),
        ).resolves.toBe(true);
        await expect(store.cancel(run)).resolves.toBe(false);
        expect((await store.getOutcome(run))?.status).toBe("completed");
        const foreign = { spaceId: otherSpaceId, runId: run.runId };
        await expect(store.getOutcome(foreign)).resolves.toBeUndefined();
        await expect(store.cancel(foreign)).resolves.toBe(false);
      }));
  });
}
