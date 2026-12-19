import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  approvalRulesOf,
  dueRoutinesPage,
  inboundRoutineCandidates,
  routineById,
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

// The stores are module state; the unit project may share modules across files.
afterEach(() => useRoutineStores(undefined));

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

describe("inbound routine candidates", () => {
  const target = { spaceId: "s1", botId: "b1", userId: "u1", threadId: "t1" };
  const when = (n: number) => new Date(2026, 0, n);
  const row = (over: Record<string, unknown>) => ({
    ...routine(),
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    emailSenders: null,
    memberUserId: null,
    updatedAt: when(1),
    ...over,
  });
  const list = vi.fn();
  const p = prisma as unknown as {
    routine: { findMany: ReturnType<typeof vi.fn>; findUnique: ReturnType<typeof vi.fn> };
    bot: { findFirst: ReturnType<typeof vi.fn> };
  };
  const db = { ...p, bot: { findFirst: vi.fn() } } as never;
  const botFindFirst = (db as unknown as typeof p).bot.findFirst;

  it("runs today's query without the store", async () => {
    const findMany = vi.fn().mockResolvedValue([]);
    await inboundRoutineCandidates({ routine: { findMany }, bot: {} } as never, target, {
      kind: "webhook",
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          botId: "b1",
          spaceId: "s1",
          active: true,
          webhookEnabled: true,
        }),
        orderBy: { updatedAt: "desc" },
      }),
    );
  });

  it("filters the store's routines by owner, trigger and the member's own chat", async () => {
    useRoutineStores({ routines: { list } as never });
    list.mockResolvedValue([
      row({ id: "old", webhookEnabled: true, updatedAt: when(1) }),
      row({ id: "new", webhookEnabled: true, updatedAt: when(3) }),
      row({ id: "inactive", webhookEnabled: true, active: false }),
      row({ id: "other-owner", webhookEnabled: true, userId: "u2" }),
      row({ id: "not-webhook" }),
      row({ id: "private", webhookEnabled: true, memberUserId: "u1", updatedAt: when(2) }),
      row({ id: "someone-elses", webhookEnabled: true, memberUserId: "u2" }),
    ]);
    botFindFirst.mockResolvedValue(null);
    const ids = async () =>
      (await inboundRoutineCandidates(db, target, { kind: "webhook" })).map((r) => r.id);
    expect(await ids()).toEqual(["new", "old"]);
    expect(list).toHaveBeenCalledWith({ spaceId: "s1", botId: "b1" });
    botFindFirst.mockResolvedValue({ id: "b1" });
    expect(await ids()).toEqual(["new", "private", "old"]);
  });

  it("reads the member's own chat from the bot and main-chat stores when both are set", async () => {
    const bots = { get: vi.fn() };
    const mainChats = { find: vi.fn() };
    useRoutineStores({
      routines: { list } as never,
      bots: bots as never,
      mainChats: mainChats as never,
    });
    list.mockResolvedValue([
      row({ id: "shared", webhookEnabled: true, updatedAt: when(1) }),
      row({ id: "private", webhookEnabled: true, memberUserId: "u1", updatedAt: when(2) }),
    ]);
    botFindFirst.mockClear();
    const ids = async () =>
      (await inboundRoutineCandidates(db, target, { kind: "webhook" })).map((r) => r.id);
    bots.get.mockResolvedValue({ conversationMode: "private" });
    mainChats.find.mockResolvedValue("t1");
    expect(await ids()).toEqual(["private", "shared"]);
    expect(bots.get).toHaveBeenCalledWith({ spaceId: "s1", id: "b1" });
    expect(mainChats.find).toHaveBeenCalledWith("s1", { memberBotId: "b1", memberUserId: "u1" });
    mainChats.find.mockResolvedValue("another-thread");
    expect(await ids()).toEqual(["shared"]);
    mainChats.find.mockResolvedValue("t1");
    bots.get.mockResolvedValue({ conversationMode: "shared" });
    expect(await ids()).toEqual(["shared"]);
    bots.get.mockResolvedValue(null);
    expect(await ids()).toEqual(["shared"]);
    expect(botFindFirst).not.toHaveBeenCalled();
  });

  it("matches a chat provider and the email senders a routine accepts", async () => {
    useRoutineStores({ routines: { list } as never });
    list.mockResolvedValue([
      row({ id: "slack", messageProvider: "slack" }),
      row({ id: "mail", emailSenders: "owner" }),
      row({ id: "mail-domain", emailSenders: "domain" }),
    ]);
    const kinds = async (trigger: Parameters<typeof inboundRoutineCandidates>[2]) =>
      (await inboundRoutineCandidates(db, target, trigger)).map((r) => r.id);
    expect(await kinds({ kind: "message", provider: "slack" })).toEqual(["slack"]);
    expect(await kinds({ kind: "email", senders: ["owner"] })).toEqual(["mail"]);
    expect(await kinds({ kind: "email", senders: ["owner", "domain"] })).toEqual([
      "mail",
      "mail-domain",
    ]);
    expect(botFindFirst).not.toHaveBeenCalled();
  });

  it("reads one routine by id from the store or from Prisma", async () => {
    p.routine.findUnique.mockResolvedValue({ id: "r1" });
    expect(await routineById(prisma, { spaceId: "s1", id: "r1" })).toEqual({ id: "r1" });
    expect(p.routine.findUnique).toHaveBeenCalledWith({ where: { id: "r1" } });
    useRoutineStores({ routines: { get: routines.get } as never });
    routines.get.mockResolvedValue(undefined);
    expect(await routineById(prisma, { spaceId: "s1", id: "r1" })).toBeNull();
    expect(routines.get).toHaveBeenCalledWith("s1", "r1");
  });
});

describe("dueRoutinesPage", () => {
  const now = new Date("2026-01-01T00:00:00.000Z");

  it("asks the store for a page outside paused Spaces and passes its cursor on", async () => {
    const listDue = vi.fn().mockResolvedValue({
      items: [routine({ id: "r1", nextRunAt: now })],
      nextCursor: "next",
    });
    useRoutineStores({ routines: { listDue } as never });
    const page = await dueRoutinesPage(prisma, { now, lookahead: 60_000, limit: 2, cursor: "c" });
    expect(listDue).toHaveBeenCalledWith({
      now,
      lookahead: 60_000,
      limit: 2,
      cursor: "c",
      excludePausedSpaces: true,
    });
    expect(page).toEqual({ items: [{ id: "r1", nextRunAt: now }], nextCursor: "next" });
  });

  it("runs the Prisma scan with an opaque cursor when the flag is off", async () => {
    const rows = [
      { id: "a", nextRunAt: now },
      { id: "b", nextRunAt: now },
    ];
    const findMany = vi.fn().mockResolvedValueOnce(rows).mockResolvedValueOnce([rows[1]]);
    const reader = { routine: { findMany } } as never;
    const first = await dueRoutinesPage(reader, { now, lookahead: 60_000, limit: 2 });
    expect(first.items).toEqual(rows);
    expect(first.nextCursor).toEqual(expect.any(String));
    expect(findMany.mock.calls[0]?.[0]).toMatchObject({
      where: {
        AND: [
          {
            active: true,
            nextRunAt: { lte: new Date("2026-01-01T00:01:00.000Z") },
            space: { pausedAt: null },
          },
        ],
      },
      take: 2,
    });
    const second = await dueRoutinesPage(reader, {
      now,
      lookahead: 60_000,
      limit: 2,
      cursor: first.nextCursor as string,
    });
    expect(second.nextCursor).toBeUndefined();
    expect(findMany.mock.calls[1]?.[0].where.AND[1]).toEqual({
      OR: [{ nextRunAt: { gt: now } }, { nextRunAt: now, id: { gt: "b" } }],
    });
  });
});
