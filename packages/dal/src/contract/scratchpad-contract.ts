import { describe, expect, it } from "vitest";
import type { ScratchpadScope, ScratchpadStore } from "../tasks/scratchpad-store.js";

type Fixture = {
  store: ScratchpadStore;
  /** The bot's shared scratchpad. */
  shared: ScratchpadScope;
  /** A member's private notes with the same bot. */
  member: ScratchpadScope;
  /** Another bot in the same space, and a scope in a different space. */
  otherBot: ScratchpadScope;
  otherSpace: ScratchpadScope;
  /** A user id to record as the author. */
  userId: string;
  cleanup?: () => Promise<void>;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The behaviour every `ScratchpadStore` backend must have, including scope isolation. */
export function describeScratchpadContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ScratchpadStore contract: ${name}`, () => {
    async function withScratchpad(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const note = (title: string, status = "open", notes = "") => ({
      userId: "",
      title,
      status,
      notes,
    });

    it("creates an item and reads it back by id", () =>
      withScratchpad(async ({ store, shared, userId }) => {
        const created = await store.create(shared, {
          ...note("Call the plumber", "open", "n"),
          userId,
        });
        expect(created).toMatchObject({
          botId: shared.botId,
          title: "Call the plumber",
          status: "open",
          notes: "n",
        });
        expect(created.id).toBeTruthy();
        const found = await store.get(shared, created.id);
        expect(found).toMatchObject({ id: created.id, title: "Call the plumber", notes: "n" });
        expect(found?.createdAt.getTime()).toBe(created.createdAt.getTime());
        await expect(store.get(shared, "missing-id")).resolves.toBeUndefined();
      }));

    it("lists most recently updated first and filters by status", () =>
      withScratchpad(async ({ store, shared, userId }) => {
        const first = await store.create(shared, { ...note("first"), userId });
        await pause(5);
        const parked = await store.create(shared, { ...note("second", "parked"), userId });
        await pause(5);
        const done = await store.create(shared, { ...note("third", "done"), userId });
        expect((await store.list(shared)).map((i) => i.id)).toEqual([done.id, parked.id, first.id]);
        expect(
          (await store.list(shared, { statuses: ["open", "parked"] })).map((i) => i.id),
        ).toEqual([parked.id, first.id]);
        expect(await store.list(shared, { statuses: [] })).toEqual([]);
        await pause(5);
        await store.update(shared, first.id, { notes: "touched" });
        expect((await store.list(shared)).map((i) => i.id)).toEqual([first.id, done.id, parked.id]);
        await expect(store.count(shared, "parked")).resolves.toBe(1);
        await expect(store.count(shared, "open")).resolves.toBe(1);
        await expect(store.count(shared, "done")).resolves.toBe(1);
      }));

    it("updates only the fields given and moves updatedAt forward", () =>
      withScratchpad(async ({ store, shared, userId }) => {
        const created = await store.create(shared, { ...note("a", "open", "keep"), userId });
        await pause(5);
        const updated = await store.update(shared, created.id, { status: "parked", title: "b" });
        expect(updated).toMatchObject({
          id: created.id,
          title: "b",
          status: "parked",
          notes: "keep",
        });
        expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
        await expect(store.count(shared, "parked")).resolves.toBe(1);
        await expect(store.count(shared, "open")).resolves.toBe(0);
        await expect(store.update(shared, "missing-id", { title: "x" })).resolves.toBeUndefined();
      }));

    it("removes an item and returns what it removed", () =>
      withScratchpad(async ({ store, shared, userId }) => {
        const created = await store.create(shared, { ...note("gone"), userId });
        await expect(store.remove(shared, created.id)).resolves.toMatchObject({
          id: created.id,
          title: "gone",
        });
        await expect(store.get(shared, created.id)).resolves.toBeUndefined();
        await expect(store.remove(shared, created.id)).resolves.toBeUndefined();
        await expect(store.list(shared)).resolves.toEqual([]);
      }));

    it("keeps shared, member, other-bot and other-space scratchpads apart", () =>
      withScratchpad(async ({ store, shared, member, otherBot, otherSpace, userId }) => {
        const mine = await store.create(member, { ...note("private"), userId });
        const ours = await store.create(shared, { ...note("shared"), userId });
        expect((await store.list(shared)).map((i) => i.id)).toEqual([ours.id]);
        expect((await store.list(member)).map((i) => i.id)).toEqual([mine.id]);
        expect(await store.list(otherBot)).toEqual([]);
        expect(await store.list(otherSpace)).toEqual([]);
        for (const scope of [shared, otherBot, otherSpace]) {
          await expect(store.get(scope, mine.id)).resolves.toBeUndefined();
          await expect(store.update(scope, mine.id, { title: "x" })).resolves.toBeUndefined();
          await expect(store.remove(scope, mine.id)).resolves.toBeUndefined();
        }
        for (const scope of [member, otherBot, otherSpace]) {
          await expect(store.get(scope, ours.id)).resolves.toBeUndefined();
          await expect(store.remove(scope, ours.id)).resolves.toBeUndefined();
        }
        await expect(store.count(shared, "open")).resolves.toBe(1);
        await expect(store.get(member, mine.id)).resolves.toMatchObject({ title: "private" });
        await expect(store.get(shared, ours.id)).resolves.toMatchObject({ title: "shared" });
      }));
  });
}
