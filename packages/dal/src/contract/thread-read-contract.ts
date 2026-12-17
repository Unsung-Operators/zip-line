import { describe, expect, it } from "vitest";
import type { ThreadReader, ThreadReadStore } from "../threads/thread-read-store.js";

type Fixture = {
  store: ThreadReadStore;
  /** A chat whose newest message has sequence 5, and the member reading it. */
  reader: ThreadReader;
  /** Sets the chat's newest message sequence, as new messages arriving would. */
  setLatestSeq: (seq: number) => Promise<void>;
  /** A chat that does not exist, for the same member. */
  missingThread: ThreadReader;
  cleanup?: () => Promise<void>;
};

const HOUR = 60 * 60 * 1000;

/** The behaviour every `ThreadReadStore` backend must have. */
export function describeThreadReadContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ThreadReadStore contract: ${name}`, () => {
    async function withChat(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("has no state for a member who never touched the chat, and reading it creates none", () =>
      withChat(async ({ store, reader }) => {
        await expect(store.get(reader)).resolves.toBeUndefined();
        await expect(store.markRead(reader)).resolves.toBeNull();
        await expect(store.get(reader)).resolves.toBeUndefined();
      }));

    it("marks a chat unread at the newest message and clears it by reading", () =>
      withChat(async ({ store, reader }) => {
        await store.setUnread(reader, true);
        await expect(store.get(reader)).resolves.toMatchObject({
          unread: true,
          lastReadSeq: 5,
          snoozedUntil: null,
        });
        await expect(store.markRead(reader)).resolves.toBeNull();
        await expect(store.get(reader)).resolves.toMatchObject({ unread: false, lastReadSeq: 5 });
      }));

    it("places the New divider after what was read, and a partial read keeps the chat unread", () =>
      withChat(async ({ store, reader, setLatestSeq }) => {
        await store.setUnread(reader, true);
        await setLatestSeq(8);
        await expect(store.markRead(reader, { displayedSeq: 6 })).resolves.toBe(5);
        await expect(store.get(reader)).resolves.toMatchObject({ unread: true, lastReadSeq: 6 });
        await expect(store.markRead(reader)).resolves.toBe(6);
        await expect(store.get(reader)).resolves.toMatchObject({ unread: false, lastReadSeq: 8 });
      }));

    it("never moves the cursor backwards", () =>
      withChat(async ({ store, reader }) => {
        await store.setUnread(reader, true);
        await store.markRead(reader, { displayedSeq: 2 });
        await expect(store.get(reader)).resolves.toMatchObject({ unread: true, lastReadSeq: 5 });
      }));

    it("marks a chat read from the list without moving the cursor", () =>
      withChat(async ({ store, reader }) => {
        await store.setUnread(reader, false);
        await expect(store.get(reader)).resolves.toBeUndefined();
        await store.setUnread(reader, true);
        await store.setUnread(reader, false);
        await expect(store.get(reader)).resolves.toMatchObject({ unread: false, lastReadSeq: 5 });
      }));

    it("snoozes, reports who is snoozing, and wakes", () =>
      withChat(async ({ store, reader }) => {
        const thread = { spaceId: reader.spaceId, threadId: reader.threadId };
        await store.setSnooze(reader, new Date(Date.now() + HOUR));
        await expect(store.get(reader)).resolves.toMatchObject({ unread: false, lastReadSeq: 5 });
        expect((await store.get(reader))?.snoozedUntil).toBeInstanceOf(Date);
        const snoozing = await store.membersSnoozing(thread, [reader.userId, "someone-else"]);
        expect([...snoozing]).toEqual([reader.userId]);
        await store.setSnooze(reader, null);
        expect((await store.get(reader))?.snoozedUntil).toBeNull();
        expect((await store.membersSnoozing(thread, [reader.userId])).size).toBe(0);
        await expect(store.membersSnoozing(thread, [])).resolves.toEqual(new Set());
      }));

    it("ends a snooze that has run out when the chat is read", () =>
      withChat(async ({ store, reader }) => {
        const thread = { spaceId: reader.spaceId, threadId: reader.threadId };
        await store.setSnooze(reader, new Date(Date.now() - 1000));
        expect((await store.membersSnoozing(thread, [reader.userId])).size).toBe(0);
        await store.markRead(reader);
        expect((await store.get(reader))?.snoozedUntil).toBeNull();
      }));

    it("does nothing for a chat that does not exist", () =>
      withChat(async ({ store, missingThread }) => {
        await store.setUnread(missingThread, true);
        await store.setSnooze(missingThread, new Date(Date.now() + HOUR));
        await expect(store.markRead(missingThread)).resolves.toBeNull();
        await expect(store.get(missingThread)).resolves.toBeUndefined();
      }));

    it("keeps one member's state apart from another's", () =>
      withChat(async ({ store, reader }) => {
        const other = { ...reader, userId: `${reader.userId}-other` };
        await store.setUnread(reader, true);
        await expect(store.get(other)).resolves.toBeUndefined();
      }));
  });
}
