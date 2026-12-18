import { describe, expect, it } from "vitest";
import type { RoutineStore } from "../routines/routine-store.js";

type Fixture = {
  store: RoutineStore;
  /** A Space with its bot and a member, and a second Space. */
  spaceId: string;
  botId: string;
  userId: string;
  otherSpaceId: string;
  otherBotId: string;
  otherUserId: string;
  cleanup?: () => Promise<void>;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const at = (iso: string) => new Date(iso);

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
        const ids = (await store.listDue(now, 1000)).map((r) => r.id);
        expect(ids.indexOf(early.id)).toBeGreaterThanOrEqual(0);
        expect(ids.indexOf(early.id)).toBeLessThan(ids.indexOf(late.id));
        for (const r of [inactive, future, none]) expect(ids).not.toContain(r.id);
        expect((await store.listDue(now, 1)).length).toBe(1);
        // Turning it off or moving it forward takes it out; turning it on brings it in.
        await store.update(spaceId, early.id, { active: false });
        await store.update(spaceId, inactive.id, { active: true });
        const after = (await store.listDue(now, 1000)).map((r) => r.id);
        expect(after).not.toContain(early.id);
        expect(after).toContain(inactive.id);
        await store.update(spaceId, late.id, { nextRunAt: at("2999-06-01T00:00:00.000Z") });
        expect((await store.listDue(now, 1000)).map((r) => r.id)).not.toContain(late.id);
        await store.remove(spaceId, inactive.id);
        expect((await store.listDue(now, 1000)).map((r) => r.id)).not.toContain(inactive.id);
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
          (await store.listDue(at("2002-01-01T00:00:00.000Z"), 1000)).map((r) => r.id),
        ).not.toContain(created.id);
      }));
  });
}
