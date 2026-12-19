import { describe, expect, it } from "vitest";
import type { DueQuery, RoutineRecord, RoutineStore } from "../routines/routine-store.js";

type Fixture = {
  store: RoutineStore;
  /** A Space with its bot and a member, and a second Space. */
  spaceId: string;
  botId: string;
  userId: string;
  otherSpaceId: string;
  otherBotId: string;
  otherUserId: string;
  /** Marks a Space as paused by an operator, as the backend knows it. */
  pauseSpace: (spaceId: string) => Promise<void>;
  /** Records a run of the routine in `status`, last touched now, as the backend knows runs. */
  startRun: (run: { spaceId: string; routineId: string; status: string }) => Promise<void>;
  cleanup?: () => Promise<void>;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (iso: string) => new Date(iso);

/** Every page of a due scan, with each page's size. */
async function scanDue(store: RoutineStore, query: Omit<DueQuery, "cursor">) {
  const items: RoutineRecord[] = [];
  const sizes: number[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < 10_000; page++) {
    const result = await store.listDue({ ...query, ...(cursor ? { cursor } : {}) });
    items.push(...result.items);
    sizes.push(result.items.length);
    cursor = result.nextCursor;
    if (!cursor) return { items, sizes };
  }
  throw new Error("The due scan never ended.");
}

/** The behaviour every `RoutineStore` backend must have, including Space isolation. */
export function describeRoutineContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`RoutineStore contract: ${name}`, () => {
    async function withRoutines(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("creates a routine with the table defaults and reads it back", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "Digest",
          prompt: "Summarise",
        });
        expect(created).toMatchObject({
          spaceId,
          botId,
          userId,
          name: "Digest",
          prompt: "Summarise",
          crons: [],
          timezone: "UTC",
          active: false,
          notify: true,
          inChat: false,
          threadMode: "main",
          accountFailures: 0,
          failurePaused: false,
          historyControls: null,
          watch: null,
          eventFilters: {},
          nextRunAt: null,
          memberUserId: null,
          threadId: null,
        });
        const found = await store.get(spaceId, created.id);
        expect(found).toEqual(created);
        await expect(store.get(spaceId, "missing-id")).resolves.toBeUndefined();
      }));

    it("round-trips schedule fields, JSON fields and dates", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "Weekly",
          prompt: "p",
          crons: ["0 9 * * 1", "0 9 * * 4"],
          timezone: "America/New_York",
          active: true,
          threadMode: "keyed",
          nextRunAt: at("2030-01-07T14:00:00.000Z"),
          endsAt: at("2031-01-01T00:00:00.000Z"),
          eventFilters: { webhook: { contains: ["deploy"] } },
          historyControls: { replay: "recent", recentMessages: 5 },
          watch: { kind: "http", url: "https://example.test" },
        });
        const found = await store.get(spaceId, created.id);
        expect(found).toMatchObject({
          crons: ["0 9 * * 1", "0 9 * * 4"],
          timezone: "America/New_York",
          active: true,
          threadMode: "keyed",
          eventFilters: { webhook: { contains: ["deploy"] } },
          historyControls: { replay: "recent", recentMessages: 5 },
          watch: { kind: "http", url: "https://example.test" },
        });
        expect(found?.nextRunAt?.toISOString()).toBe("2030-01-07T14:00:00.000Z");
        expect(found?.endsAt?.toISOString()).toBe("2031-01-01T00:00:00.000Z");
      }));

    it("patches fields, clears nullable ones and bumps updatedAt", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "Old",
          prompt: "p",
          watch: { kind: "http" },
          endsAt: at("2031-01-01T00:00:00.000Z"),
        });
        await pause(5);
        const updated = await store.update(spaceId, created.id, {
          name: "New",
          active: true,
          watch: null,
          endsAt: null,
          crons: ["* * * * *"],
        });
        expect(updated).toMatchObject({
          id: created.id,
          name: "New",
          prompt: "p",
          active: true,
          watch: null,
          endsAt: null,
          crons: ["* * * * *"],
        });
        expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
        expect(updated!.createdAt.getTime()).toBe(created.createdAt.getTime());
        await expect(store.get(spaceId, created.id)).resolves.toEqual(updated);
        await expect(store.update(spaceId, "missing-id", { name: "x" })).resolves.toBeUndefined();
      }));

    it("lists by Space, bot and member, oldest first", () =>
      withRoutines(
        async ({ store, spaceId, botId, userId, otherSpaceId, otherBotId, otherUserId }) => {
          const a = await store.create({ spaceId, botId, userId, name: "a", prompt: "p" });
          await pause(5);
          const b = await store.create({
            spaceId,
            botId,
            userId,
            name: "b",
            prompt: "p",
            memberUserId: userId,
          });
          await store.create({
            spaceId: otherSpaceId,
            botId: otherBotId,
            userId: otherUserId,
            name: "foreign",
            prompt: "p",
          });
          expect((await store.list({ spaceId })).map((r) => r.id)).toEqual([a.id, b.id]);
          expect((await store.list({ spaceId, botId })).map((r) => r.id)).toEqual([a.id, b.id]);
          expect(await store.list({ spaceId, botId: "other-bot" })).toEqual([]);
          expect((await store.list({ spaceId, memberUserId: null })).map((r) => r.id)).toEqual([
            a.id,
          ]);
          expect((await store.list({ spaceId, memberUserId: userId })).map((r) => r.id)).toEqual([
            b.id,
          ]);
        },
      ));

    it("never reads, changes or deletes another Space's routine", () =>
      withRoutines(async ({ store, spaceId, botId, userId, otherSpaceId }) => {
        const mine = await store.create({ spaceId, botId, userId, name: "mine", prompt: "p" });
        await expect(store.get(otherSpaceId, mine.id)).resolves.toBeUndefined();
        await expect(
          store.update(otherSpaceId, mine.id, { name: "hijacked" }),
        ).resolves.toBeUndefined();
        await expect(store.remove(otherSpaceId, mine.id)).resolves.toBeUndefined();
        await expect(
          store.advance(otherSpaceId, mine.id, {
            expectedNextRunAt: at("2030-01-01T00:00:00.000Z"),
            nextRunAt: null,
            lastRunAt: new Date(),
          }),
        ).resolves.toBe(false);
        expect((await store.get(spaceId, mine.id))?.name).toBe("mine");
      }));

    it("removes a routine and returns what was deleted", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({ spaceId, botId, userId, name: "gone", prompt: "p" });
        await expect(store.remove(spaceId, created.id)).resolves.toEqual(created);
        await expect(store.get(spaceId, created.id)).resolves.toBeUndefined();
        await expect(store.remove(spaceId, created.id)).resolves.toBeUndefined();
      }));

    it("lists only active routines that are due, earliest first, within the limit", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const make = (name: string, patch: object) =>
          store.create({ spaceId, botId, userId, name, prompt: "p", ...patch });
        // Far-past times keep other tests' routines (the table is shared) out of the way of order checks.
        const early = await make("early", {
          active: true,
          nextRunAt: at("2001-01-01T00:00:00.000Z"),
        });
        const late = await make("late", {
          active: true,
          nextRunAt: at("2001-01-02T00:00:00.000Z"),
        });
        const inactive = await make("off", {
          active: false,
          nextRunAt: at("2001-01-01T12:00:00.000Z"),
        });
        const future = await make("future", {
          active: true,
          nextRunAt: at("2999-01-01T00:00:00.000Z"),
        });
        const none = await make("none", { active: true });
        const now = at("2001-06-01T00:00:00.000Z");
        const ids = (await scanDue(store, { now, limit: 1000 })).items.map((r) => r.id);
        expect(ids.indexOf(early.id)).toBeGreaterThanOrEqual(0);
        expect(ids.indexOf(early.id)).toBeLessThan(ids.indexOf(late.id));
        for (const r of [inactive, future, none]) expect(ids).not.toContain(r.id);
        expect((await store.listDue({ now, limit: 1 })).items.length).toBe(1);
        // Turning it off or moving it forward takes it out; turning it on brings it in.
        await store.update(spaceId, early.id, { active: false });
        await store.update(spaceId, inactive.id, { active: true });
        const after = (await scanDue(store, { now, limit: 1000 })).items.map((r) => r.id);
        expect(after).not.toContain(early.id);
        expect(after).toContain(inactive.id);
        await store.update(spaceId, late.id, { nextRunAt: at("2999-06-01T00:00:00.000Z") });
        expect((await scanDue(store, { now, limit: 1000 })).items.map((r) => r.id)).not.toContain(
          late.id,
        );
        await store.remove(spaceId, inactive.id);
        expect((await scanDue(store, { now, limit: 1000 })).items.map((r) => r.id)).not.toContain(
          inactive.id,
        );
      }));

    it("pages through what is due with an opaque cursor, in order, without repeats", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const made: string[] = [];
        for (let i = 0; i < 5; i++) {
          const r = await store.create({
            spaceId,
            botId,
            userId,
            name: `page${i}`,
            prompt: "p",
            active: true,
            nextRunAt: at(`2005-01-01T00:00:0${i}.000Z`),
          });
          made.push(r.id);
        }
        const now = at("2005-01-02T00:00:00.000Z");
        const { items, sizes } = await scanDue(store, { now, limit: 2 });
        const ids = items.map((r) => r.id);
        expect(new Set(ids).size).toBe(ids.length);
        expect(ids.filter((id) => made.includes(id))).toEqual(made);
        expect(sizes.every((size) => size <= 2)).toBe(true);
        // Every page but the last is full.
        expect(sizes.slice(0, -1).every((size) => size === 2)).toBe(true);
        const times = items.map((r) => r.nextRunAt?.getTime() ?? 0);
        expect(times).toEqual([...times].sort((a, b) => a - b));
        // A scan that fits one page has no cursor.
        const first = await store.listDue({ now, limit: 100_000 });
        expect(first.nextCursor).toBeUndefined();
        await expect(store.listDue({ now, limit: 2, cursor: "not-a-cursor" })).rejects.toThrow();
      }));

    it("looks ahead of now by the lookahead, inclusive", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const make = (name: string, nextRunAt: Date) =>
          store.create({ spaceId, botId, userId, name, prompt: "p", active: true, nextRunAt });
        const now = at("2006-01-01T00:00:00.000Z");
        const exactly = await make("edge", new Date(now.getTime() + 60_000));
        const past = await make("past", new Date(now.getTime() + 59_999));
        const beyond = await make("beyond", new Date(now.getTime() + 60_001));
        const ids = async (lookahead?: number) =>
          (
            await scanDue(store, {
              now,
              limit: 1000,
              ...(lookahead === undefined ? {} : { lookahead }),
            })
          ).items.map((r) => r.id);
        const without = await ids();
        for (const r of [exactly, past, beyond]) expect(without).not.toContain(r.id);
        const within = await ids(60_000);
        expect(within).toContain(exactly.id);
        expect(within).toContain(past.id);
        expect(within).not.toContain(beyond.id);
      }));

    it("leaves out the routines of paused Spaces when asked, and fills pages past them", () =>
      withRoutines(
        async ({
          store,
          spaceId,
          botId,
          userId,
          otherSpaceId,
          otherBotId,
          otherUserId,
          pauseSpace,
        }) => {
          const mine = [];
          const theirs = [];
          for (let i = 0; i < 3; i++) {
            mine.push(
              await store.create({
                spaceId,
                botId,
                userId,
                name: `mine${i}`,
                prompt: "p",
                active: true,
                nextRunAt: at(`2007-01-01T00:00:0${i * 2}.000Z`),
              }),
            );
            theirs.push(
              await store.create({
                spaceId: otherSpaceId,
                botId: otherBotId,
                userId: otherUserId,
                name: `theirs${i}`,
                prompt: "p",
                active: true,
                nextRunAt: at(`2007-01-01T00:00:0${i * 2 + 1}.000Z`),
              }),
            );
          }
          await pauseSpace(otherSpaceId);
          const now = at("2007-01-02T00:00:00.000Z");
          const all = (await scanDue(store, { now, limit: 1000 })).items.map((r) => r.id);
          for (const r of [...mine, ...theirs]) expect(all).toContain(r.id);
          const scan = await scanDue(store, { now, limit: 2, excludePausedSpaces: true });
          const ids = scan.items.map((r) => r.id);
          for (const r of mine) expect(ids).toContain(r.id);
          for (const r of theirs) expect(ids).not.toContain(r.id);
          expect(scan.items.some((r) => r.spaceId === otherSpaceId)).toBe(false);
          expect(scan.sizes.slice(0, -1).every((size) => size === 2)).toBe(true);
        },
      ));

    it("updates only while the expected snapshot still holds", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "fence",
          prompt: "p",
          active: true,
          nextRunAt: at("2008-01-01T00:00:00.000Z"),
        });
        // A stale snapshot loses and changes nothing.
        expect(
          await store.update(
            spaceId,
            created.id,
            { name: "stale" },
            { expect: { updatedAt: at("2000-01-01T00:00:00.000Z") } },
          ),
        ).toBeUndefined();
        expect(
          await store.update(spaceId, created.id, { name: "stale" }, { expect: { active: false } }),
        ).toBeUndefined();
        expect(
          await store.update(
            spaceId,
            created.id,
            { name: "stale" },
            { expect: { nextRunAt: null } },
          ),
        ).toBeUndefined();
        expect((await store.get(spaceId, created.id))?.name).toBe("fence");
        // The current snapshot wins, and only one of two writers holding it does.
        const snapshot = {
          updatedAt: created.updatedAt,
          nextRunAt: created.nextRunAt,
          active: created.active,
        };
        const results = await Promise.all(
          ["a", "b"].map((name) =>
            store.update(spaceId, created.id, { name }, { expect: snapshot }),
          ),
        );
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(["a", "b"]).toContain((await store.get(spaceId, created.id))?.name);
      }));

    it("clears the computer approval first when the write approves afresh", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "approve",
          prompt: "p",
          computerPromptHash: "old",
        });
        const seen: string[] = [];
        const updated = await store.update(
          spaceId,
          created.id,
          { computerPromptHash: "new" },
          {
            resetComputerPromptHash: true,
            beforeWrite: async () => {
              seen.push("checked");
            },
          },
        );
        expect(updated?.computerPromptHash).toBe("new");
        expect(seen).toEqual(["checked"]);
        // A failed check leaves the routine, and its approval, as they were.
        await expect(
          store.update(
            spaceId,
            created.id,
            { name: "no", computerPromptHash: "newer" },
            {
              resetComputerPromptHash: true,
              beforeWrite: async () => {
                throw new Error("not paired");
              },
            },
          ),
        ).rejects.toThrow("not paired");
        const after = await store.get(spaceId, created.id);
        expect(after?.name).toBe("approve");
        expect(after?.computerPromptHash).toBe("new");
        // Another Space cannot do it.
        expect(
          await store.update(
            "someone-elses-space",
            created.id,
            { name: "x" },
            { resetComputerPromptHash: true },
          ),
        ).toBeUndefined();
      }));

    it("advances a due routine once; a second firing of the same run loses", () =>
      withRoutines(async ({ store, spaceId, botId, userId }) => {
        const due = at("2001-03-01T09:00:00.000Z");
        const created = await store.create({
          spaceId,
          botId,
          userId,
          name: "tick",
          prompt: "p",
          active: true,
          nextRunAt: due,
        });
        const step = {
          expectedNextRunAt: due,
          nextRunAt: at("2001-03-02T09:00:00.000Z"),
          lastRunAt: at("2001-03-01T09:00:01.000Z"),
        };
        const results = await Promise.all([
          store.advance(spaceId, created.id, step),
          store.advance(spaceId, created.id, step),
          store.advance(spaceId, created.id, step),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        const found = await store.get(spaceId, created.id);
        expect(found?.nextRunAt?.toISOString()).toBe("2001-03-02T09:00:00.000Z");
        expect(found?.lastRunAt?.toISOString()).toBe("2001-03-01T09:00:01.000Z");
        // A one-time routine ends with no next run, and leaves the due list.
        await expect(
          store.advance(spaceId, created.id, {
            expectedNextRunAt: at("2001-03-02T09:00:00.000Z"),
            nextRunAt: null,
            lastRunAt: at("2001-03-02T09:00:01.000Z"),
          }),
        ).resolves.toBe(true);
        expect((await store.get(spaceId, created.id))?.nextRunAt).toBeNull();
        expect(
          (await scanDue(store, { now: at("2002-01-01T00:00:00.000Z"), limit: 1000 })).items.map(
            (r) => r.id,
          ),
        ).not.toContain(created.id);
      }));

    it("deletes only while the expected snapshot holds, and only in its own Space", () =>
      withRoutines(async ({ store, spaceId, botId, userId, otherSpaceId }) => {
        const made = await store.create({ spaceId, botId, userId, name: "gone", prompt: "p" });
        const stale = new Date(made.updatedAt.getTime() - 1000);
        await expect(
          store.removeIf(spaceId, made.id, { expect: { updatedAt: stale } }),
        ).resolves.toBeUndefined();
        await expect(
          store.removeIf(otherSpaceId, made.id, { expect: { updatedAt: made.updatedAt } }),
        ).resolves.toBeUndefined();
        await expect(
          store.removeIf(spaceId, made.id, { expect: { userId: `${userId}-other` } }),
        ).resolves.toBeUndefined();
        await expect(store.get(spaceId, made.id)).resolves.toBeDefined();
        const removed = await store.removeIf(spaceId, made.id, {
          expect: { updatedAt: made.updatedAt, userId, active: false, endsAt: null },
        });
        expect(removed?.id).toBe(made.id);
        await expect(store.get(spaceId, made.id)).resolves.toBeUndefined();
        await expect(store.removeIf(spaceId, made.id, {})).resolves.toBeUndefined();
      }));

    it("deletes only while no run matches the activity guard", () =>
      withRoutines(async ({ store, spaceId, botId, userId, startRun }) => {
        const busy = await store.create({ spaceId, botId, userId, name: "busy", prompt: "p" });
        const idle = await store.create({ spaceId, botId, userId, name: "idle", prompt: "p" });
        await startRun({ spaceId, routineId: busy.id, status: "running" });
        await startRun({ spaceId, routineId: idle.id, status: "completed" });
        const guard = { statuses: ["queued", "running"] };
        await expect(
          store.removeIf(spaceId, busy.id, { noRunActivity: guard }),
        ).resolves.toBeUndefined();
        await expect(store.get(spaceId, busy.id)).resolves.toBeDefined();
        // A finished run blocks only when it was touched after the guard's time.
        const hour = 3_600_000;
        await expect(
          store.removeIf(spaceId, idle.id, {
            noRunActivity: { ...guard, updatedAfter: new Date(Date.now() - hour) },
          }),
        ).resolves.toBeUndefined();
        const removed = await store.removeIf(spaceId, idle.id, {
          noRunActivity: { ...guard, updatedAfter: new Date(Date.now() + hour) },
        });
        expect(removed?.id).toBe(idle.id);
        await expect(store.get(spaceId, idle.id)).resolves.toBeUndefined();
      }));

    it("lists the routines whose schedule ended, quiet ones only when asked", () =>
      withRoutines(async ({ store, spaceId, botId, userId, startRun }) => {
        const ended = (name: string, over: Record<string, unknown> = {}) =>
          store.create({
            spaceId,
            botId,
            userId,
            name,
            prompt: "p",
            active: true,
            nextRunAt: null,
            endsAt: at("2009-01-01T00:00:00.000Z"),
            ...over,
          } as never);
        const stranded = await ended("stranded");
        const busy = await ended("busy-ended");
        await startRun({ spaceId, routineId: busy.id, status: "running" });
        const scheduled = await ended("scheduled", { nextRunAt: at("2030-01-01T00:00:00.000Z") });
        const paused = await ended("inactive", { active: false });
        const open = await ended("no-end", { endsAt: null });
        const ids = async (quiet?: { statuses: string[] }) =>
          (await store.listEnded({ limit: 100_000, ...(quiet ? { quiet } : {}) })).map((r) => r.id);
        const all = await ids();
        expect(all).toContain(stranded.id);
        expect(all).toContain(busy.id);
        for (const r of [scheduled, paused, open]) expect(all).not.toContain(r.id);
        const quiet = await ids({ statuses: ["queued", "running"] });
        expect(quiet).toContain(stranded.id);
        expect(quiet).not.toContain(busy.id);
        expect(await store.listEnded({ limit: 1 })).toHaveLength(1);
        expect(await store.listEnded({ limit: 0 })).toEqual([]);
      }));

    it("lists a user's routines that are backed off, across Spaces", () =>
      withRoutines(
        async ({ store, spaceId, botId, userId, otherSpaceId, otherBotId, otherUserId }) => {
          const make = (space: string, bot: string, user: string, name: string) =>
            store.create({ spaceId: space, botId: bot, userId: user, name, prompt: "p" });
          const held = await make(spaceId, botId, userId, "held");
          const clear = await make(spaceId, botId, userId, "clear");
          const theirs = await make(otherSpaceId, otherBotId, otherUserId, "theirs");
          for (const r of [held, theirs])
            await store.update(r.spaceId, r.id, { accountFailures: 2 });
          const ids = (await store.listBackedOff(userId)).map((r) => r.id);
          expect(ids).toContain(held.id);
          expect(ids).not.toContain(clear.id);
          expect(ids).not.toContain(theirs.id);
          expect((await store.listBackedOff(otherUserId)).map((r) => r.id)).toContain(theirs.id);
        },
      ));
  });
}
