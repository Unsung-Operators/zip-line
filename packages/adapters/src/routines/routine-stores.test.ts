import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalRulesOf,
  routineOwnerId,
  routinePromptOf,
  routineScheduleView,
  useRoutineStores,
} from "./routine-stores.js";

const routine = (over: Record<string, unknown> = {}) => ({
  id: "r1",
  spaceId: "s1",
  botId: "b1",
  userId: "u1",
  threadId: null,
  name: "Digest",
  prompt: "Summarise",
  timezone: "UTC",
  crons: ["0 9 * * *"],
  watch: null,
  endsAt: null,
  active: true,
  nextRunAt: null,
  ...over,
});

const routines = { get: vi.fn() };
const approvalRules = { list: vi.fn() };
const prisma = {
  routine: { findUnique: vi.fn(), findFirst: vi.fn() },
  spaceSettingOverride: { findUnique: vi.fn() },
} as never;

beforeEach(() => {
  vi.resetAllMocks();
  useRoutineStores(undefined);
});

describe("routine reads without the stores", () => {
  it("run today's Prisma queries", async () => {
    const p = prisma as unknown as {
      routine: { findUnique: ReturnType<typeof vi.fn>; findFirst: ReturnType<typeof vi.fn> };
    };
    p.routine.findUnique.mockResolvedValue({ userId: "u1" });
    p.routine.findFirst.mockResolvedValue({ prompt: "p" });
    expect(await routineOwnerId(prisma, { id: "r1", spaceId: "s1" })).toBe("u1");
    expect(await routinePromptOf(prisma, { id: "r1", spaceId: "s1", botId: "b1" })).toEqual({
      prompt: "p",
    });
    expect(p.routine.findFirst).toHaveBeenCalledWith({
      where: { id: "r1", spaceId: "s1", botId: "b1" },
      select: { prompt: true },
    });
  });
});

describe("routine reads on the stores", () => {
  beforeEach(() => useRoutineStores({ routines: routines as never }));

  it("reads the author and the schedule from the RoutineStore", async () => {
    routines.get.mockResolvedValue(routine());
    expect(await routineOwnerId(prisma, { id: "r1", spaceId: "s1" })).toBe("u1");
    expect(await routineScheduleView(prisma, { id: "r1", spaceId: "s1" })).toMatchObject({
      name: "Digest",
      crons: ["0 9 * * *"],
      active: true,
    });
    expect(routines.get).toHaveBeenCalledWith("s1", "r1");
  });

  it("answers null for a routine the Space does not have", async () => {
    routines.get.mockResolvedValue(undefined);
    expect(await routineOwnerId(prisma, { id: "r1", spaceId: "s1" })).toBeNull();
    expect(await routineScheduleView(prisma, { id: "r1", spaceId: "s1" })).toBeNull();
  });

  it("matches the bot and the group thread of the prompt lookup", async () => {
    routines.get.mockResolvedValue(routine({ threadId: "t1" }));
    const target = { id: "r1", spaceId: "s1", botId: "b1" };
    expect(await routinePromptOf(prisma, { ...target, threadId: "t1" })).toEqual({
      prompt: "Summarise",
    });
    expect(await routinePromptOf(prisma, { ...target, threadId: "t2" })).toBeNull();
    expect(await routinePromptOf(prisma, { ...target, botId: "b2" })).toBeNull();
    expect(await routinePromptOf(prisma, target)).toEqual({ prompt: "Summarise" });
  });
});

describe("approval rules", () => {
  const scope = { userId: "u1", spaceId: "s1" };
  const p = prisma as unknown as {
    spaceSettingOverride: { findUnique: ReturnType<typeof vi.fn> };
  };

  it("reads the owner's copy: the account's, or the Space override", async () => {
    useRoutineStores({ approvalRules: approvalRules as never });
    approvalRules.list.mockResolvedValue([]);
    p.spaceSettingOverride.findUnique.mockResolvedValueOnce(null);
    await approvalRulesOf(prisma, scope);
    expect(approvalRules.list).toHaveBeenLastCalledWith({ kind: "account", userId: "u1" });
    p.spaceSettingOverride.findUnique.mockResolvedValueOnce({ setting: "confirmations" });
    await approvalRulesOf(prisma, scope);
    expect(approvalRules.list).toHaveBeenLastCalledWith({
      kind: "space",
      spaceId: "s1",
      userId: "u1",
    });
  });
});
