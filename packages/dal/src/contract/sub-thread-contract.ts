import { ClientError } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { SubThreadStore } from "../threads/sub-thread-store.js";
import type { ThreadWorld } from "./thread-world.js";

type Fixture = {
  world: ThreadWorld;
  /** The store as `userId` would use it. */
  storeFor(userId: string): SubThreadStore;
};

const kindOf = (promise: Promise<unknown>) =>
  promise.then(
    () => undefined,
    (error: unknown) => (error instanceof ClientError ? error.kind : String(error)),
  );
const later = () => new Promise((resolve) => setTimeout(resolve, 15));

/** The behaviour every `SubThreadStore` backend must have. */
export function describeSubThreadContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`SubThreadStore contract: ${name}`, () => {
    async function withWorld(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.world.cleanup();
      }
    }

    it("branches from a bot's chat and from one of its messages", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const messageId = await world.addMessage(world.sharedMain, 0);
        const created = await store.create(actor, {
          parentThreadId: world.sharedMain,
          parentMessageId: messageId,
          title: "  Plan  ",
        });
        expect(created).toMatchObject({
          parentThreadId: world.sharedMain,
          parentMessageId: messageId,
          botId: world.sharedBotId,
          key: null,
          title: "Plan",
          closedAt: null,
          messageCount: 0,
        });
        expect(created.createdAt).toBeInstanceOf(Date);
        await expect(store.get(actor, created.id)).resolves.toEqual(created);
        await expect(
          kindOf(
            store.create(actor, { parentThreadId: world.sharedMain, parentMessageId: "gone" }),
          ),
        ).resolves.toBe("BAD_REQUEST");
      }));

    it("takes sub-threads only of a bot's main chat", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const child = await store.create(actor, { parentThreadId: world.sharedMain });
        await expect(kindOf(store.create(actor, { parentThreadId: child.id }))).resolves.toBe(
          "NOT_FOUND",
        );
        await expect(
          kindOf(store.create(actor, { parentThreadId: "missing-thread" })),
        ).resolves.toBe("NOT_FOUND");
        await expect(kindOf(store.get(actor, "missing-thread"))).resolves.toBe("NOT_FOUND");
        await expect(kindOf(store.get(actor, world.sharedMain))).resolves.toBe("NOT_FOUND");
      }));

    it("keeps a key unique within a chat", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const keyed = await store.create(actor, {
          parentThreadId: world.sharedMain,
          key: "deploys",
        });
        await expect(
          kindOf(store.create(actor, { parentThreadId: world.sharedMain, key: "deploys" })),
        ).resolves.toBe("CONFLICT");
        await store.create(actor, { parentThreadId: world.sharedMain, key: "other" });
        const found = await store.list(actor, { parentThreadId: world.sharedMain, key: "deploys" });
        expect(found.map((thread) => thread.id)).toEqual([keyed.id]);
      }));

    it("lists newest first by state, and closes and reopens", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const parentThreadId = world.sharedMain;
        const first = await store.create(actor, { parentThreadId, title: "first" });
        await later();
        const second = await store.create(actor, { parentThreadId, title: "second" });
        const ids = async (state?: "open" | "closed" | "all") =>
          (await store.list(actor, { parentThreadId, state })).map((thread) => thread.id);
        await expect(ids()).resolves.toEqual([second.id, first.id]);

        const closed = await store.close(actor, first.id);
        expect(closed.closedAt).toBeInstanceOf(Date);
        await expect(store.close(actor, first.id)).resolves.toMatchObject({
          closedAt: closed.closedAt,
        });
        await expect(ids()).resolves.toEqual([second.id]);
        await expect(ids("closed")).resolves.toEqual([first.id]);
        await expect(ids("all")).resolves.toEqual([second.id, first.id]);
        await expect(store.get(actor, first.id)).resolves.toMatchObject({ id: first.id });

        await expect(store.reopen(actor, first.id)).resolves.toMatchObject({ closedAt: null });
        await expect(ids()).resolves.toEqual([second.id, first.id]);
      }));

    it("lists every open sub-thread of the bots' chats the actor can read", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const shared = await store.create(actor, { parentThreadId: world.sharedMain });
        await later();
        const own = await store.create(actor, { parentThreadId: world.adaPrivateMain });
        const closed = await store.create(actor, { parentThreadId: world.sharedMain });
        await store.close(actor, closed.id);
        const open = (await store.listOpen(actor)).map((thread) => thread.id);
        expect(open).toEqual([own.id, shared.id]);
        // Bea sees the shared bot's, not Ada's private chat.
        const beaOpen = await storeFor(world.bea).listOpen({
          spaceId: world.spaceId,
          userId: world.bea,
        });
        expect(beaOpen.map((thread) => thread.id)).toEqual([shared.id]);
      }));

    it("keeps a private chat's sub-threads to its member", () =>
      withWorld(async ({ world, storeFor }) => {
        const ada = { spaceId: world.spaceId, userId: world.ada };
        const bea = { spaceId: world.spaceId, userId: world.bea };
        const own = await storeFor(world.ada).create(ada, { parentThreadId: world.adaPrivateMain });
        await expect(kindOf(storeFor(world.bea).get(bea, own.id))).resolves.toBe("NOT_FOUND");
        await expect(
          kindOf(storeFor(world.bea).create(bea, { parentThreadId: world.adaPrivateMain })),
        ).resolves.toBe("NOT_FOUND");
        await expect(kindOf(storeFor(world.bea).rename(bea, own.id, "mine now"))).resolves.toBe(
          "NOT_FOUND",
        );
        const hers = await storeFor(world.bea).create(bea, {
          parentThreadId: world.beaPrivateMain,
        });
        await expect(
          storeFor(world.bea).list(bea, { parentThreadId: world.beaPrivateMain }),
        ).resolves.toEqual([hers]);
      }));

    it("renames, and clears a title renamed to nothing", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        const created = await store.create(actor, {
          parentThreadId: world.sharedMain,
          title: "old",
        });
        await expect(store.rename(actor, created.id, "  new name ")).resolves.toMatchObject({
          title: "new name",
        });
        await expect(store.rename(actor, created.id, "   ")).resolves.toMatchObject({
          title: null,
        });
      }));

    it("opens a keyed thread for work once, even when events race", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const input = {
          spaceId: world.spaceId,
          userId: world.ada,
          parentThreadId: world.sharedMain,
        };
        const results = await Promise.all(
          [1, 2, 3].map(() => store.openForWork({ ...input, key: "webhook:42", title: "Hook" })),
        );
        expect(new Set(results.map((result) => result.id)).size).toBe(1);
        expect(results.filter((result) => result.created)).toHaveLength(1);
        await expect(store.openForWork({ ...input, key: " webhook:42 " })).resolves.toEqual({
          id: results[0]!.id,
          created: false,
        });
        const a = await store.openForWork(input);
        const b = await store.openForWork(input);
        expect(a.created && b.created && a.id !== b.id).toBe(true);
        await expect(
          kindOf(store.openForWork({ ...input, parentThreadId: "missing-thread" })),
        ).resolves.toBe("NOT_FOUND");
      }));

    it("closes a sub-thread for finished work once, and never a main chat", () =>
      withWorld(async ({ world, storeFor }) => {
        const store = storeFor(world.ada);
        const opened = await store.openForWork({
          spaceId: world.spaceId,
          userId: world.ada,
          parentThreadId: world.sharedMain,
        });
        const target = { spaceId: world.spaceId, threadId: opened.id };
        await expect(store.closeForWork(target)).resolves.toBe(true);
        await expect(store.closeForWork(target)).resolves.toBe(false);
        await expect(
          store.closeForWork({ spaceId: world.spaceId, threadId: world.sharedMain }),
        ).resolves.toBe(false);
        const actor = { spaceId: world.spaceId, userId: world.ada };
        await expect(store.get(actor, opened.id)).resolves.toMatchObject({ id: opened.id });
        expect((await store.get(actor, opened.id)).closedAt).toBeInstanceOf(Date);
      }));
  });
}
