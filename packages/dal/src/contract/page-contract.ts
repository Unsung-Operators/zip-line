import { describe, expect, it } from "vitest";
import type { PageStore } from "../pages/page-store.js";

type Fixture = {
  store: PageStore;
  spaceId: string;
  /** A different space, as the same caller would see it. */
  otherSpaceId: string;
  userId: string;
  /** A bot of `spaceId`, to attach pages to. */
  botId: string;
  /** Another owner in `spaceId`; backends whose row security keeps one owner per session leave it out. */
  otherUserId?: string;
  /** A group of `spaceId`; backends that need a group row to exist leave it out. */
  groupId?: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `PageStore` backend must have, including space isolation. */
export function describePageContract(name: string, setup: () => Promise<Fixture>, enabled = true) {
  describe.skipIf(!enabled)(`PageStore contract: ${name}`, () => {
    async function withStore(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const page = (f: Fixture, title: string, extra: Record<string, unknown> = {}) => ({
      spaceId: f.spaceId,
      userId: f.userId,
      botId: f.botId,
      title,
      source: `<Page>${title}</Page>`,
      code: `render(${JSON.stringify(title)})`,
      ...extra,
    });
    const scope = (f: Fixture, extra: Record<string, unknown> = {}) => ({
      spaceId: f.spaceId,
      userId: f.userId,
      botId: f.botId,
      groupId: null,
      memberUserId: null,
      ...extra,
    });
    const ids = (items: { id: string }[]) => items.map((item) => item.id);

    it("creates a page with its first version and reads both back", () =>
      withStore(async (f) => {
        const { page: created, version } = await f.store.create(
          page(f, "Plan", { abilities: ["ask"], images: { logo: { artifactId: "a1" } } }),
        );
        expect(created).toMatchObject({
          spaceId: f.spaceId,
          userId: f.userId,
          botId: f.botId,
          groupId: null,
          memberUserId: null,
          title: "Plan",
          icon: null,
          visibility: "private",
          pinnedAt: null,
          currentVersion: 1,
        });
        expect(version).toMatchObject({
          pageId: created.id,
          version: 1,
          title: "Plan",
          source: "<Page>Plan</Page>",
          code: 'render("Plan")',
          abilities: ["ask"],
          images: { logo: { artifactId: "a1" } },
        });
        const found = await f.store.get(f.spaceId, created.id);
        expect(found).toMatchObject({ id: created.id, currentVersion: 1 });
        expect(found?.updatedAt.getTime()).toBe(created.updatedAt.getTime());
        const stored = await f.store.getVersion(f.spaceId, created.id, 1);
        expect(stored).toMatchObject({ id: version.id, source: "<Page>Plan</Page>" });
        await expect(f.store.get(f.spaceId, "missing-id")).resolves.toBeUndefined();
        await expect(f.store.getVersion(f.spaceId, created.id, 2)).resolves.toBeUndefined();
      }));

    it("saves the next version, makes it current and lists versions newest first", () =>
      withStore(async (f) => {
        const { page: created } = await f.store.create(page(f, "Plan"));
        const saved = await f.store.saveVersion({
          spaceId: f.spaceId,
          pageId: created.id,
          expectedVersion: 1,
          source: "v2 source",
          code: "v2 code",
          abilities: [],
        });
        expect(saved?.page).toMatchObject({ id: created.id, currentVersion: 2, title: "Plan" });
        expect(saved?.version).toMatchObject({ version: 2, title: "Plan", source: "v2 source" });
        expect(saved!.page.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
        const renamed = await f.store.saveVersion({
          spaceId: f.spaceId,
          pageId: created.id,
          expectedVersion: 2,
          title: "Plan B",
          source: "v3 source",
          code: "v3 code",
        });
        expect(renamed?.page).toMatchObject({ currentVersion: 3, title: "Plan B" });
        expect((await f.store.get(f.spaceId, created.id))?.title).toBe("Plan B");
        const versions = await f.store.listVersions(f.spaceId, created.id);
        expect(versions.map((v) => [v.version, v.title])).toEqual([
          [3, "Plan B"],
          [2, "Plan"],
          [1, "Plan"],
        ]);
      }));

    it("refuses a save built on a version that is no longer current", () =>
      withStore(async (f) => {
        const { page: created } = await f.store.create(page(f, "Plan"));
        const next = { spaceId: f.spaceId, pageId: created.id, source: "s", code: "c" };
        await expect(f.store.saveVersion({ ...next, expectedVersion: 1 })).resolves.toBeDefined();
        await expect(f.store.saveVersion({ ...next, expectedVersion: 1 })).resolves.toBeUndefined();
        await expect(
          f.store.saveVersion({ ...next, pageId: "missing-id", expectedVersion: 1 }),
        ).resolves.toBeUndefined();
        expect((await f.store.listVersions(f.spaceId, created.id)).map((v) => v.version)).toEqual([
          2, 1,
        ]);
        expect((await f.store.get(f.spaceId, created.id))?.currentVersion).toBe(2);
      }));

    it("lists what a chat reaches, newest update first, in pages", () =>
      withStore(async (f) => {
        const first = await f.store.create(page(f, "Alpha plan"));
        const second = await f.store.create(page(f, "Beta"));
        const third = await f.store.create(page(f, "Gamma plan"));
        // Saving moves a page to the front.
        await f.store.saveVersion({
          spaceId: f.spaceId,
          pageId: first.page.id,
          expectedVersion: 1,
          source: "s",
          code: "c",
        });
        const all = await f.store.listReachable(scope(f), { limit: 10 });
        expect(ids(all)).toEqual([first.page.id, third.page.id, second.page.id]);
        expect(all[0]).toMatchObject({ title: "Alpha plan", visibility: "private" });
        const head = await f.store.listReachable(scope(f), { limit: 2 });
        expect(ids(head)).toEqual([first.page.id, third.page.id]);
        const tail = await f.store.listReachable(scope(f), {
          limit: 2,
          after: { updatedAt: head[1]!.updatedAt, id: head[1]!.id },
        });
        expect(ids(tail)).toEqual([second.page.id]);
        const plans = await f.store.listReachable(scope(f), { limit: 10, titleContains: "PLAN" });
        expect(ids(plans)).toEqual([first.page.id, third.page.id]);
        const none = await f.store.listReachable(scope(f), { limit: 10, titleContains: "zzz" });
        expect(none).toEqual([]);
      }));

    it("keeps other owners', other bots' and private-chat pages out of the list", () =>
      withStore(async (f) => {
        const mine = await f.store.create(page(f, "Mine"));
        const private_ = await f.store.create(page(f, "Private", { memberUserId: f.userId }));
        if (f.otherUserId) await f.store.create(page(f, "Theirs", { userId: f.otherUserId }));
        const seen = (items: { id: string }[]) => ids(items).sort();
        expect(seen(await f.store.listReachable(scope(f), { limit: 10 }))).toEqual([mine.page.id]);
        expect(
          seen(await f.store.listReachable(scope(f, { memberUserId: f.userId }), { limit: 10 })),
        ).toEqual([mine.page.id, private_.page.id].sort());
        expect(
          await f.store.listReachable(scope(f, { botId: `${f.botId}-other` }), { limit: 10 }),
        ).toEqual([]);
      }));

    it("reaches a group's pages from the group's chat, once", () =>
      withStore(async (f) => {
        if (!f.groupId) return;
        const group = await f.store.create(page(f, "Group page", { groupId: f.groupId }));
        const both = await f.store.create(
          page(f, "Bot and group", { groupId: f.groupId, botId: f.botId }),
        );
        const groupOnly = await f.store.create(
          page(f, "Only group", { groupId: f.groupId, botId: null }),
        );
        const seen = ids(
          await f.store.listReachable(scope(f, { groupId: f.groupId }), { limit: 10 }),
        );
        expect(new Set(seen).size).toBe(seen.length);
        expect(seen.sort()).toEqual([group.page.id, both.page.id, groupOnly.page.id].sort());
        const fromBot = ids(await f.store.listReachable(scope(f), { limit: 10 }));
        expect(fromBot.sort()).toEqual([group.page.id, both.page.id].sort());
      }));

    it("deletes a page with all its versions, and only in its own space", () =>
      withStore(async (f) => {
        const { page: created } = await f.store.create(page(f, "Plan"));
        await f.store.saveVersion({
          spaceId: f.spaceId,
          pageId: created.id,
          expectedVersion: 1,
          source: "s",
          code: "c",
        });
        await expect(f.store.remove(f.otherSpaceId, created.id)).resolves.toBe(false);
        expect(await f.store.get(f.spaceId, created.id)).toBeDefined();
        await expect(f.store.remove(f.spaceId, created.id)).resolves.toBe(true);
        await expect(f.store.remove(f.spaceId, created.id)).resolves.toBe(false);
        expect(await f.store.get(f.spaceId, created.id)).toBeUndefined();
        expect(await f.store.getVersion(f.spaceId, created.id, 1)).toBeUndefined();
        expect(await f.store.listVersions(f.spaceId, created.id)).toEqual([]);
        expect(await f.store.listReachable(scope(f), { limit: 10 })).toEqual([]);
      }));

    it("does not show a page to another space", () =>
      withStore(async (f) => {
        const { page: created } = await f.store.create(page(f, "Plan"));
        expect(await f.store.get(f.otherSpaceId, created.id)).toBeUndefined();
        expect(await f.store.getVersion(f.otherSpaceId, created.id, 1)).toBeUndefined();
        expect(await f.store.listVersions(f.otherSpaceId, created.id)).toEqual([]);
        await expect(
          f.store.saveVersion({
            spaceId: f.otherSpaceId,
            pageId: created.id,
            expectedVersion: 1,
            source: "s",
            code: "c",
          }),
        ).resolves.toBeUndefined();
        expect(
          await f.store.listReachable(scope(f, { spaceId: f.otherSpaceId }), { limit: 10 }),
        ).toEqual([]);
      }));
  });
}
