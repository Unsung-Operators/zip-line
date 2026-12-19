import type * as Db from "@rakazo/db";
import { afterEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({
  createThreadMessageInTransaction: vi.fn(),
  appendEventInTransaction: vi.fn(),
}));
vi.mock("@rakazo/db", async (importOriginal) => ({
  ...(await importOriginal<typeof Db>()),
  ...db,
}));

import { releaseRoutineBackoffs } from "./routine-backoff.js";
import {
  deleteSpentRoutine,
  deleteStrandedEndedRoutines,
  endRoutinePastItsEnd,
} from "./routine-end.js";
import { useRoutineStores } from "./routine-stores.js";

afterEach(() => useRoutineStores(undefined));

const endsAt = new Date("2026-11-23T23:59:59.999Z");
const updatedAt = new Date("2026-11-23T10:00:00.000Z");
const routine = {
  id: "r1",
  spaceId: "s1",
  botId: "b1",
  userId: "u1",
  threadId: null,
  memberUserId: null,
  name: "Black Friday",
  active: true,
  nextRunAt: null,
  lastRunAt: new Date("2026-11-23T09:00:00.000Z"),
  crons: ["0 9 * * *"],
  watch: null,
  webhookEnabled: false,
  githubEnabled: false,
  messageProvider: null,
  emailSenders: null,
  endsAt,
  updatedAt,
};

function setup() {
  const prisma = {
    routine: { findMany: vi.fn(), findUnique: vi.fn(), deleteMany: vi.fn(), updateMany: vi.fn() },
    bot: { findUnique: vi.fn(async () => null), findFirst: vi.fn(async () => null) },
  };
  const events = { notify: vi.fn(), publishSpaceChange: vi.fn(async () => undefined) };
  return { prisma, events, deps: { prisma, events } as never };
}

describe("routine end on the RoutineStore", () => {
  it("deletes a spent routine through removeIf, fenced on what was read and on busy runs", async () => {
    const store = { get: vi.fn(async () => routine), removeIf: vi.fn(async () => routine) };
    useRoutineStores({ routines: store as never });
    const { prisma, events, deps } = setup();
    await expect(
      deleteSpentRoutine(deps, { spaceId: "s1", routineId: "r1", userId: "u1" }),
    ).resolves.toBe(true);
    expect(store.removeIf).toHaveBeenCalledWith("s1", "r1", {
      expect: { updatedAt, userId: "u1", active: true, nextRunAt: null, endsAt },
      noRunActivity: { statuses: expect.any(Array) },
    });
    expect(prisma.routine.deleteMany).not.toHaveBeenCalled();
    expect(events.publishSpaceChange).toHaveBeenCalledWith("s1", "routines");
  });

  it("keeps the routine when the delete's conditions no longer hold", async () => {
    const store = { get: vi.fn(async () => routine), removeIf: vi.fn(async () => undefined) };
    useRoutineStores({ routines: store as never });
    const { events, deps } = setup();
    await expect(
      deleteSpentRoutine(deps, { spaceId: "s1", routineId: "r1", userId: "u1" }),
    ).resolves.toBe(false);
    expect(events.publishSpaceChange).not.toHaveBeenCalled();
  });

  it("ends a routine past its end: deletes it, or stops its schedule while a run is busy", async () => {
    const scheduledAt = new Date("2026-11-24T00:00:00.000Z");
    const due = { userId: "u1", active: true, nextRunAt: scheduledAt, endsAt };
    const store = { removeIf: vi.fn(), update: vi.fn() };
    useRoutineStores({ routines: store as never });
    const { prisma, deps } = setup();
    const ended = { ...routine, id: "r1" };
    store.removeIf.mockResolvedValueOnce(routine);
    await expect(endRoutinePastItsEnd(deps, ended, scheduledAt)).resolves.toBe(true);
    expect(store.removeIf).toHaveBeenLastCalledWith("s1", "r1", {
      expect: due,
      noRunActivity: { statuses: expect.any(Array) },
    });
    store.removeIf.mockResolvedValueOnce(undefined);
    store.update.mockResolvedValueOnce(routine);
    await expect(endRoutinePastItsEnd(deps, ended, scheduledAt)).resolves.toBe(true);
    expect(store.update).toHaveBeenCalledWith("s1", "r1", { nextRunAt: null }, { expect: due });
    store.removeIf.mockResolvedValueOnce(undefined);
    store.update.mockResolvedValueOnce(undefined);
    await expect(endRoutinePastItsEnd(deps, ended, scheduledAt)).resolves.toBe(false);
    expect(prisma.routine.deleteMany).not.toHaveBeenCalled();
    expect(prisma.routine.updateMany).not.toHaveBeenCalled();
  });

  it("sweeps stranded ended routines from listEnded with the quiet-hour guard", async () => {
    const now = new Date("2026-11-23T12:00:00.000Z");
    const store = {
      listEnded: vi.fn(async () => [routine]),
      get: vi.fn(async () => routine),
      removeIf: vi.fn(async () => routine),
    };
    useRoutineStores({ routines: store as never });
    const { prisma, deps } = setup();
    await deleteStrandedEndedRoutines(deps, now);
    expect(store.listEnded).toHaveBeenCalledWith({
      limit: 50,
      quiet: {
        statuses: expect.any(Array),
        updatedAfter: new Date("2026-11-23T11:00:00.000Z"),
      },
    });
    expect(store.removeIf).toHaveBeenCalledOnce();
    expect(prisma.routine.findMany).not.toHaveBeenCalled();
  });

  it("finds the user's backed-off routines through listBackedOff, with their Spaces", async () => {
    const listBackedOff = vi.fn(async () => [{ id: "r1", spaceId: "s1" }]);
    const get = vi.fn(async () => undefined);
    useRoutineStores({ routines: { listBackedOff, get } as never });
    const { prisma, deps } = setup();
    await releaseRoutineBackoffs(
      { ...(deps as object), jobs: { enqueue: vi.fn() } } as never,
      "u1",
      new Date("2026-11-23T12:00:00.000Z"),
    );
    expect(listBackedOff).toHaveBeenCalledWith("u1");
    expect(get).toHaveBeenCalledWith("s1", "r1");
    expect(prisma.routine.findMany).not.toHaveBeenCalled();
  });
});
