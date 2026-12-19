import { describe, expect, it } from "vitest";
import type { RunLeaseStore } from "../runs/run-lease-store.js";
import type { NewRunRecord, RunRecordStore } from "../runs/run-record-store.js";

type Fixture = {
  records: RunRecordStore;
  leases: RunLeaseStore;
  /** A run the backend can store: a Postgres row needs real parent rows, DynamoDB needs none. */
  newRun: (overrides?: Partial<NewRunRecord>) => Promise<NewRunRecord>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `RunRecordStore` backend must have, together with the lease store. */
export function describeRunRecordContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`RunRecordStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const nonce = () => `nonce-${Math.random().toString(36).slice(2, 10)}`;

    it("creates a queued run with its descriptive fields and reads it back", () =>
      withFixture(async ({ records, newRun }) => {
        const run = await newRun({ modelId: "m1", thinkingLevel: "low", modelPinned: true });
        const { run: created, created: isNew } = await records.create(run);
        expect(isNew).toBe(true);
        expect(created).toMatchObject({
          id: run.runId,
          spaceId: run.spaceId,
          threadId: run.threadId,
          status: "queued",
          modelId: "m1",
          thinkingLevel: "low",
          modelPinned: true,
          error: null,
          checkpoint: null,
        });
        await expect(records.get(run)).resolves.toMatchObject({ id: run.runId });
        await expect(records.get({ ...run, runId: "missing" })).resolves.toBeUndefined();
      }));

    it("returns the first run when a client nonce is reused", () =>
      withFixture(async ({ records, newRun }) => {
        const clientNonce = nonce();
        const first = await newRun({ clientNonce });
        await records.create(first);
        const second = await newRun({ clientNonce, threadId: first.threadId });
        const again = await records.create(second);
        expect(again.created).toBe(false);
        expect(again.run.id).toBe(first.runId);
        await expect(
          records.getByNonce({ spaceId: first.spaceId, clientNonce }),
        ).resolves.toMatchObject({ id: first.runId });
        await expect(records.get(second)).resolves.toBeUndefined();
      }));

    it("changes and clears descriptive fields without touching the lease", () =>
      withFixture(async ({ records, leases, newRun }) => {
        const run = await newRun();
        await records.create(run);
        await expect(
          leases.claim(run, { workerId: "w1", now: new Date(), leaseMs: 60_000 }),
        ).resolves.toEqual({
          fence: 1,
        });
        const startedAt = new Date(Date.now() - 1000);
        const changed = await records.update(run, {
          checkpoint: "step-1",
          runSize: "512mb",
          startedAt,
          error: "boom",
        });
        expect(changed).toMatchObject({ checkpoint: "step-1", runSize: "512mb", error: "boom" });
        expect(changed?.startedAt?.getTime()).toBe(startedAt.getTime());
        expect(changed?.status).toBe("leased");
        const cleared = await records.update(run, { checkpoint: null, error: null });
        expect(cleared).toMatchObject({ checkpoint: null, error: null, runSize: "512mb" });
        await expect(leases.get(run)).resolves.toMatchObject({ status: "leased", fence: 1 });
        await expect(
          records.update({ ...run, runId: "missing" }, { error: "x" }),
        ).resolves.toBeUndefined();
      }));

    it("lists the thread's runs newest first and filters by status", () =>
      withFixture(async ({ records, leases, newRun }) => {
        const first = await newRun();
        await records.create(first);
        await new Promise((resolve) => setTimeout(resolve, 5));
        const second = await newRun({ threadId: first.threadId });
        await records.create(second);
        await leases.cancel(first);
        const all = await records.listByThread(first);
        expect(all.map((r) => r.id)).toEqual([second.runId, first.runId]);
        const queued = await records.listByThread({ ...first, statuses: ["queued"] });
        expect(queued.map((r) => r.id)).toEqual([second.runId]);
        const limited = await records.listByThread({ ...first, limit: 1 });
        expect(limited).toHaveLength(1);
        await expect(records.listByThread({ ...first, threadId: "other" })).resolves.toEqual([]);
      }));

    it("shares the run with the lease store: a run made here is claimed there", () =>
      withFixture(async ({ records, leases, newRun }) => {
        const run = await newRun();
        await records.create(run);
        await expect(leases.get(run)).resolves.toMatchObject({ status: "queued", fence: 0 });
        await expect(
          leases.claim(run, { workerId: "w", now: new Date(), leaseMs: 1000 }),
        ).resolves.toEqual({
          fence: 1,
        });
      }));
  });
}
