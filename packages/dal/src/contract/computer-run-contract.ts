import { describe, expect, it } from "vitest";
import type { ComputerRunStore, ComputerRunSubject } from "../computers/computer-run-store.js";

export type ComputerRunFixture = {
  store: ComputerRunStore;
  /** A computer the backend can attribute runs to (Postgres needs real space and user rows). */
  newComputer: (
    overrides?: Partial<Pick<ComputerRunSubject, "kind">>,
  ) => Promise<ComputerRunSubject>;
  /** Sets the lifecycle state reconcile reads; `"deleted"` removes the computer row. */
  setComputer: (
    computerId: string,
    state: { state: string; runningSince: Date | null } | "deleted",
  ) => Promise<void>;
  cleanup?: () => Promise<void>;
};

const at = (offsetMs: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0, 0) + offsetMs);

/** The behaviour every `ComputerRunStore` backend must have. */
export function describeComputerRunContract(
  name: string,
  setup: () => Promise<ComputerRunFixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ComputerRunStore contract: ${name}`, () => {
    async function withComputer(
      test: (f: ComputerRunFixture, computer: ComputerRunSubject) => Promise<void>,
    ) {
      const fixture = await setup();
      try {
        await test(fixture, await fixture.newComputer());
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("opens one run per start, with its size only when it belongs to that stretch", () =>
      withComputer(async ({ store }, computer) => {
        const start = at(0);
        const sized = {
          ...computer,
          runningSize: "large",
          runningSizeSince: start,
          ownConnection: true,
        };
        await store.recordStart(sized, start);
        await store.recordStart(sized, start);
        const runs = await store.list(computer.id);
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
          computerId: computer.id,
          spaceId: computer.spaceId,
          userId: computer.userId,
          kind: computer.kind,
          size: "large",
          ownConnection: true,
          startedAt: start,
          endedAt: null,
          endReason: null,
        });
        expect(runs[0]?.lastSeenAt).toBeInstanceOf(Date);
        await store.recordStart({ ...sized, runningSizeSince: at(-1) }, at(1000));
        expect((await store.list(computer.id))[1]?.size).toBeNull();
      }));

    it("never records a host computer", async () => {
      const fixture = await setup();
      try {
        const computer = await fixture.newComputer({ kind: "desktop" });
        await fixture.store.recordStart(computer, at(0));
        await expect(fixture.store.list(computer.id)).resolves.toEqual([]);
      } finally {
        await fixture.cleanup?.();
      }
    });

    it("closes an earlier open run when a later one starts", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        await store.recordStart(computer, at(60_000), "gone");
        const [first, second] = await store.list(computer.id);
        // The first run was seen when it started, so its end is placed there.
        expect(first).toMatchObject({ endReason: "gone", startedAt: at(0) });
        expect(first?.endedAt?.getTime()).toBe(first?.lastSeenAt?.getTime());
        expect(second).toMatchObject({ startedAt: at(60_000), endedAt: null });
      }));

    it("marks only the open run of the stretch as seen", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        await store.recordEnd({ id: computer.id, runningSince: at(0) }, "idle");
        const before = (await store.list(computer.id))[0];
        await store.recordSeen({ id: computer.id, runningSince: at(0) });
        await store.recordSeen({ id: computer.id, runningSince: null });
        expect((await store.list(computer.id))[0]).toEqual(before);
      }));

    it("ends the named stretch and leaves a newer one open", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        await store.recordStart(computer, at(60_000));
        await store.recordEnd({ id: computer.id, runningSince: at(0) }, "stopped");
        const [first, second] = await store.list(computer.id);
        expect(first?.endReason).toBe("reconciled");
        expect(second?.endedAt).toBeNull();
        await store.recordEnd({ id: computer.id, runningSince: at(60_000) }, "idle");
        const ended = (await store.list(computer.id))[1];
        expect(ended).toMatchObject({ endReason: "idle" });
        expect(ended?.endedAt).toBeInstanceOf(Date);
      }));

    it("never overwrites an end that already happened", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        await store.recordEnd({ id: computer.id, runningSince: at(0) }, "idle");
        const [ended] = await store.list(computer.id);
        await store.recordEnd({ id: computer.id, runningSince: at(0) }, "stopped");
        await store.recordEnd({ id: computer.id }, "deleted");
        expect((await store.list(computer.id))[0]).toEqual(ended);
      }));

    it("closes every open run when the end has no start", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        await store.recordEnd({ id: computer.id }, "deleted");
        expect((await store.list(computer.id))[0]).toMatchObject({ endReason: "deleted" });
      }));

    it("places a gone end where the run was last seen", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart(computer, at(0));
        const [run] = await store.list(computer.id);
        await store.recordEnd({ id: computer.id, runningSince: at(0) }, "gone");
        const [ended] = await store.list(computer.id);
        expect(ended?.endReason).toBe("gone");
        expect(ended?.endedAt?.getTime()).toBe(run?.lastSeenAt?.getTime());
      }));

    it("reconcile ends runs of stopped and deleted computers and opens a missing run", () =>
      withComputer(async ({ store, setComputer, newComputer }, computer) => {
        const gone = await newComputer();
        const idle = await newComputer();
        const missing = await newComputer();
        const running = at(0);
        await store.recordStart(gone, running);
        await store.recordStart(idle, running);
        await setComputer(gone.id, "deleted");
        await setComputer(idle.id, { state: "suspended", runningSince: null });
        await setComputer(missing.id, { state: "running", runningSince: running });
        await setComputer(computer.id, { state: "stopped", runningSince: null });

        await store.reconcile(at(3_600_000));

        expect((await store.list(gone.id))[0]).toMatchObject({ endReason: "deleted" });
        expect((await store.list(idle.id))[0]).toMatchObject({ endReason: "reconciled" });
        const opened = await store.list(missing.id);
        expect(opened).toHaveLength(1);
        expect(opened[0]).toMatchObject({ startedAt: running, endedAt: null, kind: missing.kind });

        // A second pass changes nothing.
        await store.reconcile(at(7_200_000));
        expect(await store.list(missing.id)).toEqual(opened);
      }));

    it("reconcile ends a run whose computer began a newer stretch", () =>
      withComputer(async ({ store, setComputer }, computer) => {
        await store.recordStart(computer, at(0));
        await setComputer(computer.id, { state: "running", runningSince: at(60_000) });
        await store.reconcile(at(120_000));
        const runs = await store.list(computer.id);
        expect(runs[0]).toMatchObject({ startedAt: at(0), endReason: "reconciled" });
        expect(runs[1]).toMatchObject({ startedAt: at(60_000), endedAt: null });
      }));

    it("tells which connection the latest run on a provider ref used", () =>
      withComputer(async ({ store }, computer) => {
        await store.recordStart({ ...computer, providerRef: "p1", ownConnection: false }, at(0));
        await store.recordStart(
          { ...computer, providerRef: "p1", ownConnection: true },
          at(60_000),
        );
        await store.recordStart(
          { ...computer, providerRef: "p2", ownConnection: false },
          at(120_000),
        );
        await expect(store.ownConnectionOf(computer.id, "p1")).resolves.toBe(true);
        await expect(store.ownConnectionOf(computer.id, "p2")).resolves.toBe(false);
        await expect(store.ownConnectionOf(computer.id, "p3")).resolves.toBeUndefined();
      }));
  });
}
