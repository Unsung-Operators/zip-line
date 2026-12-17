import { describe, expect, it } from "vitest";
import type { MessageStore, MessageThreadRef, PinRules } from "../messages/message-store.js";
import { DuplicateClientNonceError } from "../messages/message-store.js";

type Fixture = {
  store: MessageStore;
  /** An empty chat. */
  thread: MessageThreadRef;
  /** A second empty chat in the same space, and an id of a chat that does not exist. */
  otherThread: MessageThreadRef;
  missingThread: MessageThreadRef;
  cleanup?: () => Promise<void>;
};

const text = (value: string) => [{ kind: "text" as const, text: value }];
const everything = (limit: number): PinRules => ({
  limit,
  pinnable: () => true,
  visible: async (messages) => messages,
});

/** The behaviour every `MessageStore` backend must have, including isolation between chats. */
export function describeMessageContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`MessageStore contract: ${name}`, () => {
    async function withChat(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("numbers messages 0, 1, 2 in the order they are appended and reads them back", () =>
      withChat(async ({ store, thread }) => {
        const first = await store.append(thread, { role: "user", blocks: text("one") });
        const second = await store.append(thread, {
          role: "bot",
          blocks: text("two"),
          replyToMessageId: first.id,
        });
        expect([first.seq, second.seq]).toEqual([0, 1]);
        expect(second).toMatchObject({ role: "bot", replyToMessageId: first.id, pinnedAt: null });
        await expect(store.get(thread, first.id)).resolves.toMatchObject({
          id: first.id,
          seq: 0,
          blocks: text("one"),
        });
        await expect(store.get(thread, "nope")).resolves.toBeUndefined();
        const many = await store.getMany(thread, [first.id, second.id, "nope"]);
        expect(many.map((m) => m.id).sort()).toEqual([first.id, second.id].sort());
      }));

    it("does not append to a chat that does not exist", () =>
      withChat(async ({ store, missingThread }) => {
        await expect(
          store.append(missingThread, { role: "user", blocks: text("x") }),
        ).rejects.toThrow();
      }));

    it("rejects a repeated client nonce and finds the message by it", () =>
      withChat(async ({ store, thread, otherThread }) => {
        const sent = await store.append(thread, {
          role: "user",
          blocks: text("hi"),
          clientNonce: "n1",
        });
        await expect(
          store.append(thread, { role: "user", blocks: text("hi"), clientNonce: "n1" }),
        ).rejects.toBeInstanceOf(DuplicateClientNonceError);
        await expect(store.findByClientNonce(thread, "n1")).resolves.toMatchObject({ id: sent.id });
        await expect(store.findByClientNonce(thread, "n2")).resolves.toBeUndefined();
        // The same nonce in another chat is a different send.
        await expect(
          store.append(otherThread, { role: "user", blocks: text("hi"), clientNonce: "n1" }),
        ).resolves.toMatchObject({ seq: 0 });
        // The failed retry did not use up a sequence number.
        await expect(
          store.append(thread, { role: "bot", blocks: text("ok") }),
        ).resolves.toMatchObject({
          seq: 1,
        });
      }));

    it("pages newest first below a cursor", () =>
      withChat(async ({ store, thread }) => {
        for (let i = 0; i < 5; i++)
          await store.append(thread, { role: "user", blocks: text(`m${i}`) });
        const page = await store.listBefore(thread, { limit: 3 });
        expect(page.map((m) => m.seq)).toEqual([4, 3, 2]);
        const older = await store.listBefore(thread, { beforeSeq: 2, limit: 10 });
        expect(older.map((m) => m.seq)).toEqual([1, 0]);
        await expect(store.listBefore(thread, { beforeSeq: 0, limit: 10 })).resolves.toEqual([]);
      }));

    it("keeps chats apart", () =>
      withChat(async ({ store, thread, otherThread }) => {
        const mine = await store.append(thread, { role: "user", blocks: text("mine") });
        await store.append(otherThread, { role: "user", blocks: text("theirs") });
        await expect(store.get(otherThread, mine.id)).resolves.toBeUndefined();
        await expect(store.getMany(otherThread, [mine.id])).resolves.toEqual([]);
        await expect(store.setBlocks(otherThread, mine.id, text("hijack"))).resolves.toBe(false);
        expect((await store.listBefore(otherThread, { limit: 10 })).map((m) => m.blocks)).toEqual([
          text("theirs"),
        ]);
      }));

    it("edits a message's blocks, and reports a message that is not in the chat", () =>
      withChat(async ({ store, thread }) => {
        const message = await store.append(thread, { role: "user", blocks: text("before") });
        await expect(store.setBlocks(thread, message.id, text("after"))).resolves.toBe(true);
        await expect(store.get(thread, message.id)).resolves.toMatchObject({
          blocks: text("after"),
        });
        await expect(store.setBlocks(thread, "nope", text("x"))).resolves.toBe(false);
      }));

    it("pins newest pin first, unpins, and treats repeats as no-ops", () =>
      withChat(async ({ store, thread }) => {
        const a = await store.append(thread, { role: "user", blocks: text("a") });
        const b = await store.append(thread, { role: "user", blocks: text("b") });
        await expect(store.setPinned(thread, a.id, true, everything(5))).resolves.toBe("ok");
        await new Promise((resolve) => setTimeout(resolve, 5));
        await expect(store.setPinned(thread, b.id, true, everything(5))).resolves.toBe("ok");
        await expect(store.setPinned(thread, b.id, true, everything(5))).resolves.toBe("ok");
        expect((await store.listPinned(thread, 10)).map((m) => m.id)).toEqual([b.id, a.id]);
        await expect(store.get(thread, a.id)).resolves.toMatchObject({
          pinnedAt: expect.any(Date),
        });
        await expect(store.setPinned(thread, b.id, false, everything(5))).resolves.toBe("ok");
        await expect(store.setPinned(thread, b.id, false, everything(5))).resolves.toBe("ok");
        expect((await store.listPinned(thread, 10)).map((m) => m.id)).toEqual([a.id]);
        await expect(store.get(thread, b.id)).resolves.toMatchObject({ pinnedAt: null });
      }));

    it("enforces the pin limit, and lets hidden pins make room", () =>
      withChat(async ({ store, thread }) => {
        const ids: string[] = [];
        for (let i = 0; i < 3; i++) {
          ids.push((await store.append(thread, { role: "user", blocks: text(`m${i}`) })).id);
        }
        const [first, second, third] = ids as [string, string, string];
        await store.setPinned(thread, first, true, everything(2));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await store.setPinned(thread, second, true, everything(2));
        await expect(store.setPinned(thread, third, true, everything(2))).resolves.toBe(
          "limit_reached",
        );
        const hidingFirst: PinRules = {
          limit: 2,
          pinnable: () => true,
          visible: async (messages) => messages.filter((m) => m.id !== first),
        };
        await expect(store.setPinned(thread, third, true, hidingFirst)).resolves.toBe("ok");
        expect((await store.listPinned(thread, 10)).map((m) => m.id)).toEqual([third, second]);
        await expect(store.get(thread, first)).resolves.toMatchObject({ pinnedAt: null });
      }));

    it("refuses to pin what is not pinnable, hidden or missing", () =>
      withChat(async ({ store, thread }) => {
        const message = await store.append(thread, { role: "user", blocks: text("x") });
        const never: PinRules = { ...everything(5), pinnable: () => false };
        const hidden: PinRules = { ...everything(5), visible: async () => [] };
        await expect(store.setPinned(thread, message.id, true, never)).resolves.toBe("not_found");
        await expect(store.setPinned(thread, message.id, true, hidden)).resolves.toBe("not_found");
        await expect(store.setPinned(thread, "nope", true, everything(5))).resolves.toBe(
          "not_found",
        );
        await expect(store.listPinned(thread, 10)).resolves.toEqual([]);
      }));
  });
}
