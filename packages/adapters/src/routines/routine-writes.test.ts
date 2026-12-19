import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  createRoutineRow,
  deleteRoutineRow,
  findActorRoutine,
  listActorRoutines,
  useRoutineStores,
} from "./routine-stores.js";

const row = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  spaceId: "s1",
  botId: "b1",
  userId: "u1",
  threadId: null,
  memberUserId: null,
  ...over,
});

const store = { get: vi.fn(), list: vi.fn(), create: vi.fn(), remove: vi.fn() };
const prisma = {
  routine: { findFirst: vi.fn(), findMany: vi.fn(), create: vi.fn(), delete: vi.fn() },
  bot: { findMany: vi.fn() },
  thread: { findMany: vi.fn() },
} as never;
const p = prisma as unknown as {
  routine: Record<string, ReturnType<typeof vi.fn>> & {
    findFirst: ReturnType<typeof vi.fn>;
    delete: ReturnType<typeof vi.fn>;
  };
  bot: { findMany: ReturnType<typeof vi.fn> };
  thread: { findMany: ReturnType<typeof vi.fn> };
};
const actor = { spaceId: "s1", userId: "u2" };

beforeEach(() => {
  vi.resetAllMocks();
  useRoutineStores(undefined);
});

describe("routine writes and actor reads without the stores", () => {
  it("run today's Prisma queries", async () => {
    p.routine.findFirst.mockResolvedValue(row());
    expect(await findActorRoutine(prisma, actor, "r1", { activeBotOnly: true })).toEqual(row());
    expect(p.routine.findFirst.mock.calls[0]?.[0].where).toMatchObject({
      id: "r1",
      spaceId: "s1",
      bot: { archivedAt: null },
    });
    expect(await deleteRoutineRow(prisma, "s1", "r1")).toBe(true);
    expect(p.routine.delete).toHaveBeenCalledWith({ where: { id: "r1" } });
    await createRoutineRow(prisma, { name: "n" } as never);
    expect(p.routine.create).toHaveBeenCalledWith({ data: { name: "n" } });
  });
});

describe("routine writes and actor reads on the store", () => {
  beforeEach(() => useRoutineStores({ routines: store as never }));

  it("applies the visibility rule of routineActorVisibleWhere", async () => {
    const rows = [
      row({ id: "own-private", memberUserId: "u2" }),
      row({ id: "other-private", memberUserId: "u3" }),
      row({ id: "shared-bot", botId: "b1" }),
      row({ id: "mine", botId: "b2", userId: "u2" }),
      row({ id: "group", botId: "b2", threadId: "t1" }),
      row({ id: "hidden", botId: "b2" }),
    ];
    store.list.mockImplementation(async ({ botId }: { botId: string }) =>
      rows.filter((r) => r.botId === botId),
    );
    p.bot.findMany.mockResolvedValue([
      { id: "b1", conversationMode: "shared", archivedAt: null },
      { id: "b2", conversationMode: "private", archivedAt: null },
    ]);
    p.thread.findMany.mockResolvedValue([{ id: "t1", groupId: "g1" }]);
    const ids = (await listActorRoutines(prisma, actor, ["b1", "b2"])).map((r) => r.id);
    expect(ids).toEqual(["own-private", "shared-bot", "mine", "group"]);
    expect(p.routine.findMany).not.toHaveBeenCalled();
  });

  it("hides a routine of an archived bot when asked for active bots only", async () => {
    store.get.mockResolvedValue(row({ memberUserId: "u2" }));
    p.bot.findMany.mockResolvedValue([
      { id: "b1", conversationMode: "shared", archivedAt: new Date() },
    ]);
    expect(await findActorRoutine(prisma, actor, "r1", { activeBotOnly: true })).toBeNull();
    expect(await findActorRoutine(prisma, actor, "r1")).not.toBeNull();
  });

  it("creates with plain nulls for Prisma's null markers and deletes through the store", async () => {
    const { Prisma } = await import("@rakazo/db");
    store.create.mockResolvedValue(row());
    store.remove.mockResolvedValueOnce(row()).mockResolvedValueOnce(undefined);
    await createRoutineRow(prisma, {
      spaceId: "s1",
      botId: "b1",
      userId: "u1",
      name: "n",
      prompt: "p",
      crons: ["* * * * *"],
      eventFilters: {},
      historyControls: Prisma.DbNull,
    });
    expect(store.create.mock.calls[0]?.[0]).toMatchObject({
      crons: ["* * * * *"],
      historyControls: null,
      watch: null,
    });
    expect(p.routine.create).not.toHaveBeenCalled();
    expect(await deleteRoutineRow(prisma, "s1", "r1")).toBe(true);
    expect(await deleteRoutineRow(prisma, "s1", "r1")).toBe(false);
  });
});
