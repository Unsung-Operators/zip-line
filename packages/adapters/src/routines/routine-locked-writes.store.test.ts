import type { PrismaClient } from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";
import { backOffRoutineAfterAccountError, clearRoutineBackoff } from "./routine-backoff.js";
import { pauseRoutineAfterRepeatedFailures } from "./routine-failure-pause.js";
import { useRoutineStores } from "./routine-stores.js";

vi.mock("./routine-thread.js", () => ({ routineHomeThreadId: vi.fn(async () => null) }));

afterEach(() => useRoutineStores(undefined));

const NOW = new Date("2026-03-02T09:00:30.000Z");
const FIRST = new Date("2026-03-02T09:01:00.000Z");

/** A store that fences `update` on `updatedAt` the way the real ones do. */
function fenceStore(seed: Record<string, unknown>, beforeUpdate?: () => void) {
  let row: Record<string, unknown> = {
    id: "r1",
    spaceId: "s1",
    userId: "owner",
    active: true,
    crons: ["*/1 * * * *"],
    timezone: "UTC",
    watch: null,
    nextRunAt: FIRST,
    accountFailures: 0,
    updatedAt: new Date(1000),
    ...seed,
  };
  const update = vi.fn(
    async (
      _space: string,
      _id: string,
      patch: Record<string, unknown>,
      options?: { expect?: Record<string, unknown> },
    ) => {
      beforeUpdate?.();
      const fence = options?.expect ?? {};
      for (const [key, value] of Object.entries(fence)) {
        const have = row[key];
        const same =
          value instanceof Date ? (have as Date)?.getTime() === value.getTime() : have === value;
        if (!same) return undefined;
      }
      row = { ...row, ...patch, updatedAt: new Date((row.updatedAt as Date).getTime() + 1) };
      return row;
    },
  );
  const store = { get: vi.fn(async () => ({ ...row })), update };
  return { store, update, current: () => row };
}

function deps() {
  const enqueue = vi.fn(async () => undefined);
  return {
    enqueue,
    deps: {
      prisma: {} as unknown as PrismaClient,
      jobs: { enqueue } as never,
      events: { publishSpaceChange: vi.fn(async () => undefined) },
    },
  };
}

const ref = { routineId: "r1", userId: "owner", spaceId: "s1" };

describe("routine schedule writes on the RoutineStore", () => {
  it("backs a routine off with a fenced update and wakes it at the new time", async () => {
    const { store, update, current } = fenceStore({});
    useRoutineStores({ routines: store as never });
    const { deps: d, enqueue } = deps();
    await backOffRoutineAfterAccountError(d, ref, NOW);
    expect(update).toHaveBeenCalledWith(
      "s1",
      "r1",
      expect.objectContaining({ accountFailures: 1 }),
      { expect: { updatedAt: new Date(1000) } },
    );
    expect((current().nextRunAt as Date).getTime()).toBeGreaterThan(FIRST.getTime());
    expect(enqueue).toHaveBeenCalledTimes(1);
  });

  it("redoes the change on what a racing writer left, so neither failure is lost", async () => {
    let raced = false;
    const fixture = fenceStore({});
    const racing = fixture.store.update;
    // Another failure lands between this one's read and write.
    fixture.store.update = vi.fn(async (...args: Parameters<typeof racing>) => {
      if (!raced) {
        raced = true;
        await racing("s1", "r1", { accountFailures: 1 });
      }
      return racing(...args);
    }) as never;
    useRoutineStores({ routines: fixture.store as never });
    await backOffRoutineAfterAccountError(deps().deps, ref, NOW);
    expect(fixture.current().accountFailures).toBe(2);
  });

  it("leaves another user's run and a clear with nothing held alone", async () => {
    const { store, update } = fenceStore({});
    useRoutineStores({ routines: store as never });
    await backOffRoutineAfterAccountError(deps().deps, { ...ref, userId: "member" }, NOW);
    await clearRoutineBackoff(deps().deps, ref, NOW);
    expect(update).not.toHaveBeenCalled();
  });

  it("clears a held routine through the store", async () => {
    const { store, current } = fenceStore({ accountFailures: 3 });
    useRoutineStores({ routines: store as never });
    await clearRoutineBackoff(deps().deps, ref, NOW);
    expect(current().accountFailures).toBe(0);
  });

  it("pauses a failing routine once even when two failures race", async () => {
    const failures = Array.from({ length: 5 }, () => ({ status: "failed", error: "401 bad key" }));
    const { store, update, current } = fenceStore({ name: "Digest", memberUserId: null });
    const prisma = {
      run: { findMany: vi.fn(async () => failures) },
      routine: { findUnique: vi.fn() },
    } as unknown as PrismaClient;
    useRoutineStores({ routines: store as never });
    const d = {
      prisma,
      events: { notify: vi.fn(), publishSpaceChange: vi.fn(async () => undefined) },
    };
    const botRun = { ...ref, botId: "b1" };
    await Promise.all([
      pauseRoutineAfterRepeatedFailures(d as never, botRun, NOW),
      pauseRoutineAfterRepeatedFailures(d as never, botRun, NOW),
    ]);
    expect(current()).toMatchObject({ active: false, failurePaused: true, nextRunAt: null });
    expect(update).toHaveBeenCalled();
    expect(d.events.publishSpaceChange).toHaveBeenCalledTimes(1);
  });
});
