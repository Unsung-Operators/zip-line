import { describe, expect, it } from "vitest";
import type { ThreadHistoryStore } from "../threads/thread-history-store.js";
import type { ThreadWorld } from "./thread-world.js";

type Fixture = { world: ThreadWorld; store: ThreadHistoryStore };

/** The behaviour every `ThreadHistoryStore` backend must have. */
export function describeThreadHistoryContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ThreadHistoryStore contract: ${name}`, () => {
    async function withChat(
      test: (
        f: Fixture & { chat: { spaceId: string; threadId: string }; ids: string[] },
      ) => Promise<void>,
    ) {
      const fixture = await setup();
      try {
        const { world } = fixture;
        const ids: string[] = [];
        for (const seq of [0, 1, 2, 3, 4]) {
          ids.push(
            await world.addMessage(world.sharedMain, seq, new Date(Date.UTC(2026, 0, 1, 0, seq))),
          );
        }
        const chat = { spaceId: world.spaceId, threadId: world.sharedMain };
        await test({ ...fixture, chat, ids });
      } finally {
        await fixture.world.cleanup();
      }
    }

    it("finds a message's sequence, and nothing for a missing or another chat's message", () =>
      withChat(async ({ world, store, chat, ids }) => {
        await expect(store.seqOf(chat, ids[3]!)).resolves.toBe(3);
        await expect(store.seqOf(chat, "no-such-message")).resolves.toBeUndefined();
        const elsewhere = await world.addMessage(world.adaPrivateMain, 0);
        await expect(store.seqOf(chat, elsewhere)).resolves.toBeUndefined();
      }));

    it("pages newest first, before a cursor", () =>
      withChat(async ({ store, chat }) => {
        const newest = await store.pageBefore(chat, { take: 3 });
        expect(newest.map((row) => row.seq)).toEqual([4, 3, 2]);
        const older = await store.pageBefore(chat, { before: 2, take: 5 });
        expect(older.map((row) => row.seq)).toEqual([1, 0]);
        await expect(store.pageBefore(chat, { before: 0, take: 5 })).resolves.toEqual([]);
      }));

    it("returns the stored fields of a message", () =>
      withChat(async ({ store, chat, ids }) => {
        const [first] = await store.pageBefore(chat, { before: 1, take: 1 });
        expect(first).toMatchObject({
          id: ids[0],
          threadId: chat.threadId,
          seq: 0,
          role: "user",
          botId: null,
          replyToMessageId: null,
        });
        expect(first?.createdAt).toEqual(new Date(Date.UTC(2026, 0, 1, 0, 0)));
        expect(first?.blocks).toEqual([{ kind: "text", text: "message 0" }]);
      }));

    it("reads a window around a sequence, oldest first and capped", () =>
      withChat(async ({ store, chat }) => {
        const around = await store.window(chat, { minSeq: 1, maxSeq: 3, limit: 10 });
        expect(around.map((row) => row.seq)).toEqual([1, 2, 3]);
        const capped = await store.window(chat, { minSeq: 0, maxSeq: 4, limit: 2 });
        expect(capped.map((row) => row.seq)).toEqual([0, 1]);
        await expect(store.window(chat, { minSeq: 9, maxSeq: 12, limit: 5 })).resolves.toEqual([]);
      }));

    it("knows whether anything is older", () =>
      withChat(async ({ store, chat }) => {
        await expect(store.hasOlder(chat, 0)).resolves.toBe(false);
        await expect(store.hasOlder(chat, 1)).resolves.toBe(true);
      }));

    it("reports each chat's last activity, leaving out a chat with no message", () =>
      withChat(async ({ world, store }) => {
        const late = new Date(Date.UTC(2026, 5, 1));
        await world.addMessage(world.adaPrivateMain, 0, late);
        const latest = await store.lastActivity(world.spaceId, [
          world.sharedMain,
          world.adaPrivateMain,
          world.beaPrivateMain,
        ]);
        expect(latest.get(world.sharedMain)).toEqual(new Date(Date.UTC(2026, 0, 1, 0, 4)));
        expect(latest.get(world.adaPrivateMain)).toEqual(late);
        expect(latest.has(world.beaPrivateMain)).toBe(false);
        await expect(store.lastActivity(world.spaceId, [])).resolves.toEqual(new Map());
      }));
  });
}
