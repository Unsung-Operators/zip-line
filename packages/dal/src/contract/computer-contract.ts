import { stoppedComputer } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { ComputerCreate, ComputerStore } from "../computers/computer-store.js";

type ComputerFixture = {
  store: ComputerStore;
  /** A fresh, unused identity for a new computer (Postgres needs real space and user rows). */
  newComputer: (overrides?: Partial<ComputerCreate>) => Promise<ComputerCreate>;
  cleanup?: () => Promise<void>;
};

const at = (offsetMs: number) => new Date(Date.UTC(2026, 0, 1, 12, 0, 0, 0) + offsetMs);

/** The behaviour every `ComputerStore` backend must have. */
export function describeComputerContract(
  name: string,
  setup: () => Promise<ComputerFixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ComputerStore contract: ${name}`, () => {
    async function withStore(test: (f: ComputerFixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("creates a computer with defaults and finds it by id, scope key and home key", () =>
      withStore(async ({ store, newComputer }) => {
        const input = await newComputer({ memberBotId: null });
        const created = await store.ensure(input);
        expect(created).toMatchObject({
          spaceId: input.spaceId,
          userId: input.userId,
          scope: input.scope,
          kind: input.kind,
          state: "stopped",
          homeRevision: "empty",
          controlHolder: "none",
          controlFence: 0,
          screenGeneration: 0,
          size: "standard",
          restorePending: false,
          ownConnection: false,
          providerRef: null,
          runningSince: null,
          diskUsedBytes: null,
          maintenanceId: null,
        });
        expect(await store.get(created.id)).toEqual(created);
        expect((await store.getByScopeKey(input.scopeKey))?.id).toBe(created.id);
        expect((await store.getByHomeKey(input.homeKey))?.id).toBe(created.id);
        expect(await store.get("missing")).toBeUndefined();
        expect(await store.getByScopeKey("missing")).toBeUndefined();
      }));

    it("returns the same computer when ensure repeats or races on a scope key", () =>
      withStore(async ({ store, newComputer }) => {
        const input = await newComputer();
        const [a, b, c] = await Promise.all([
          store.ensure(input),
          store.ensure(input),
          store.ensure(input),
        ]);
        expect(b.id).toBe(a.id);
        expect(c.id).toBe(a.id);
      }));

    it("refuses a home key another computer holds", () =>
      withStore(async ({ store, newComputer }) => {
        const first = await store.ensure(await newComputer());
        const other = await newComputer({ homeKey: first.homeKey });
        await expect(store.ensure(other)).rejects.toThrow();
        expect(await store.getByScopeKey(other.scopeKey)).toBeUndefined();
      }));

    it("applies a patch and round-trips dates, nulls, bytes and counters", () =>
      withStore(async ({ store, newComputer }) => {
        const { id } = await store.ensure(await newComputer());
        const leaseEnd = at(60_000);
        expect(
          await store.update(id, {
            state: "running",
            providerRef: "box-1",
            runningSince: at(0),
            runningSize: "large",
            runningSizeSince: at(0),
            controlHolder: "user",
            controlLeaseId: "lease-1",
            controlLeaseExpiresAt: leaseEnd,
            controlFence: 3,
            diskUsedBytes: 5_000_000_000n,
            diskDismissedPercent: 80,
            restorePending: true,
            homeRevisionAt: at(5),
            updatedAt: at(10),
          }),
        ).toBe(true);
        const row = await store.get(id);
        expect(row).toMatchObject({
          state: "running",
          providerRef: "box-1",
          runningSize: "large",
          controlHolder: "user",
          controlLeaseId: "lease-1",
          controlFence: 3,
          diskUsedBytes: 5_000_000_000n,
          diskDismissedPercent: 80,
          restorePending: true,
        });
        expect(row?.runningSince).toEqual(at(0));
        expect(row?.controlLeaseExpiresAt).toEqual(leaseEnd);
        expect(row?.homeRevisionAt).toEqual(at(5));
        expect(row?.updatedAt).toEqual(at(10));

        await store.update(id, { providerRef: null, controlLeaseId: null, diskUsedBytes: null });
        const cleared = await store.get(id);
        expect(cleared).toMatchObject({
          providerRef: null,
          controlLeaseId: null,
          diskUsedBytes: null,
          state: "running",
        });
        expect(cleared?.updatedAt.getTime()).toBeGreaterThan(at(10).getTime());
      }));

    it("applies a patch only while its guard holds", () =>
      withStore(async ({ store, newComputer }) => {
        const { id } = await store.ensure(await newComputer());
        await store.update(id, { state: "booting", maintenanceId: "op-1", updatedAt: at(1) });

        expect(await store.update(id, { state: "running" }, { state: "stopped" })).toBe(false);
        expect(await store.update(id, { state: "running" }, { updatedAt: at(2) })).toBe(false);
        expect(await store.update(id, { state: "running" }, { maintenanceId: null })).toBe(false);
        expect(await store.update(id, { state: "running" }, { providerRef: "other" })).toBe(false);
        expect((await store.get(id))?.state).toBe("booting");

        expect(
          await store.update(
            id,
            { state: "running", providerRef: "box" },
            {
              state: ["stopped", "booting"],
              updatedAt: at(1),
              maintenanceId: "op-1",
              providerRef: null,
            },
          ),
        ).toBe(true);
        expect((await store.get(id))?.state).toBe("running");
        expect(await store.update(id, { state: "stopped" }, { controlLeaseId: "x" })).toBe(false);
        expect(await store.update("missing", { state: "running" })).toBe(false);
      }));

    it("lets exactly one of several concurrent claims win", () =>
      withStore(async ({ store, newComputer }) => {
        const { id } = await store.ensure(await newComputer());
        const claims = await Promise.all(
          ["a", "b", "c", "d"].map((who) =>
            store.update(id, { state: "booting", maintenanceId: who }, { state: "stopped" }),
          ),
        );
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect((await store.get(id))?.state).toBe("booting");
      }));

    it("lists computers that run, leaving out stopped, host and unstamped ones", () =>
      withStore(async ({ store, newComputer }) => {
        const running = await store.ensure(await newComputer());
        const suspending = await store.ensure(await newComputer());
        const stopped = await store.ensure(await newComputer());
        const host = await store.ensure(await newComputer({ kind: "desktop" }));
        const unstamped = await store.ensure(await newComputer());
        await store.update(running.id, { state: "running", runningSince: at(0) });
        await store.update(suspending.id, { state: "suspending", runningSince: at(1) });
        await store.update(host.id, { state: "running", runningSince: at(2) });
        await store.update(unstamped.id, { state: "running" });
        // Stopped after running: drops out again.
        await store.update(stopped.id, { state: "running", runningSince: at(3) });
        await store.update(stopped.id, stoppedComputer({ machine: "kept", control: "keep" }));

        const ids = (await store.listRunning()).map((computer) => computer.id);
        expect(ids).toContain(running.id);
        expect(ids).toContain(suspending.id);
        expect(ids).not.toContain(stopped.id);
        expect(ids).not.toContain(host.id);
        expect(ids).not.toContain(unstamped.id);
        const listed = (await store.listRunning()).find((c) => c.id === running.id);
        expect(listed?.runningSince).toEqual(at(0));
      }));

    it("deletes the computer and frees its keys", () =>
      withStore(async ({ store, newComputer }) => {
        const input = await newComputer();
        const { id } = await store.ensure(input);
        expect(await store.delete(id)).toBe(true);
        expect(await store.get(id)).toBeUndefined();
        expect(await store.getByScopeKey(input.scopeKey)).toBeUndefined();
        expect(await store.getByHomeKey(input.homeKey)).toBeUndefined();
        expect(await store.delete(id)).toBe(false);
        expect(await store.update(id, { state: "running" })).toBe(false);
      }));
  });
}
