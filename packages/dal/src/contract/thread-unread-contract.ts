import { describe, expect, it } from "vitest";
import type { ThreadReadStore } from "../threads/thread-read-store.js";
import type { ThreadUnreadStore } from "../threads/thread-unread-store.js";
import type { ThreadWorld } from "./thread-world.js";

type Fixture = {
  world: ThreadWorld;
  /** The stores as `userId` would use them. */
  storesFor(userId: string): { unread: ThreadUnreadStore; reads: ThreadReadStore };
};

/** The behaviour every `ThreadUnreadStore` backend must have. */
export function describeThreadUnreadContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ThreadUnreadStore contract: ${name}`, () => {
    async function withChat(
      test: (
        f: Fixture & { chat: { spaceId: string; threadId: string }; ids: string[] },
      ) => Promise<void>,
    ) {
      const fixture = await setup();
      try {
        const { world } = fixture;
        const ids: string[] = [];
        for (const seq of [0, 1, 2, 3, 4]) ids.push(await world.addMessage(world.sharedMain, seq));
        await test({
          ...fixture,
          chat: { spaceId: world.spaceId, threadId: world.sharedMain },
          ids,
        });
      } finally {
        await fixture.world.cleanup();
      }
    }

    it("marks a chat unread from a message: the cursor goes to just before it", () =>
      withChat(async ({ world, storesFor, chat, ids }) => {
        const { unread, reads } = storesFor(world.ada);
        const reader = { ...chat, userId: world.ada };
        await expect(unread.markUnreadFrom(reader, ids[3]!)).resolves.toBe(true);
        await expect(reads.get(reader)).resolves.toMatchObject({ unread: true, lastReadSeq: 2 });
        // Choosing an earlier message moves the cursor back.
        await expect(unread.markUnreadFrom(reader, ids[1]!)).resolves.toBe(true);
        await expect(reads.get(reader)).resolves.toMatchObject({ unread: true, lastReadSeq: 0 });
      }));

    it("refuses a message that is gone, in another chat, or in a chat that does not exist", () =>
      withChat(async ({ world, storesFor, chat }) => {
        const { unread, reads } = storesFor(world.ada);
        const reader = { ...chat, userId: world.ada };
        await expect(unread.markUnreadFrom(reader, "no-such-message")).resolves.toBe(false);
        const elsewhere = await world.addMessage(world.adaPrivateMain, 0);
        await expect(unread.markUnreadFrom(reader, elsewhere)).resolves.toBe(false);
        await expect(
          unread.markUnreadFrom({ ...reader, threadId: "missing-thread" }, elsewhere),
        ).resolves.toBe(false);
        await expect(reads.get(reader)).resolves.toBeUndefined();
      }));

    it("fans a new message out to the recipients: unread, with those who had no state caught up before it", () =>
      withChat(async ({ world, storesFor, chat }) => {
        const { unread } = storesFor(world.ada);
        await unread.markUnreadForMembers(chat, { seq: 5, recipients: [world.bea] });
        const bea = storesFor(world.bea).reads;
        await expect(bea.get({ ...chat, userId: world.bea })).resolves.toMatchObject({
          unread: true,
          lastReadSeq: 4,
          snoozedUntil: null,
        });
        await expect(
          storesFor(world.ada).reads.get({ ...chat, userId: world.ada }),
        ).resolves.toBeUndefined();
      }));

    it("keeps an existing cursor when the fan-out reaches someone who had read part of the chat", () =>
      withChat(async ({ world, storesFor, chat, ids }) => {
        const bea = storesFor(world.bea);
        const reader = { ...chat, userId: world.bea };
        await bea.unread.markUnreadFrom(reader, ids[2]!);
        await bea.reads.setUnread(reader, false);
        await bea.unread.markUnreadForMembers(chat, { seq: 7, recipients: [world.bea] });
        await expect(bea.reads.get(reader)).resolves.toMatchObject({
          unread: true,
          lastReadSeq: 1,
        });
      }));

    it("does nothing without recipients or for a chat that does not exist", () =>
      withChat(async ({ world, storesFor, chat }) => {
        const { unread, reads } = storesFor(world.ada);
        await unread.markUnreadForMembers(chat, { seq: 5, recipients: [] });
        await unread.markUnreadForMembers(
          { ...chat, threadId: "missing-thread" },
          { seq: 5, recipients: [world.bea] },
        );
        await expect(reads.get({ ...chat, userId: world.bea })).resolves.toBeUndefined();
      }));
  });
}
