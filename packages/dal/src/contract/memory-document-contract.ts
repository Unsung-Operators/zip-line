import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { MemoryDocumentStore } from "../memory/memory-document-store.js";

type Fixture = {
  store: MemoryDocumentStore;
  spaceId: string;
  /** A different space, as the same caller would see it. */
  otherSpaceId: string;
  userId: string;
  /** A bot of `spaceId`, to attach documents to. */
  botId: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `MemoryDocumentStore` backend must have, including space isolation. */
export function describeMemoryDocumentContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`MemoryDocumentStore contract: ${name}`, () => {
    async function withStore(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const path = (label: string) => `notes/${label}-${randomUUID().slice(0, 8)}.md`;
    const botDoc = (f: Fixture, docPath: string, content: string, extra = {}) => ({
      spaceId: f.spaceId,
      scope: "bot" as const,
      botId: f.botId,
      userId: f.userId,
      path: docPath,
      content,
      ...extra,
    });
    const userDoc = (f: Fixture, docPath: string, content: string, extra = {}) => ({
      spaceId: f.spaceId,
      scope: "user" as const,
      userId: f.userId,
      path: docPath,
      content,
      ...extra,
    });

    it("creates a document at revision 1 and saves later revisions with their history", () =>
      withStore(async (f) => {
        const p = path("plan");
        const first = await f.store.commit(
          botDoc(f, p, "one", { sourceRunId: "run1", sourceThreadId: "thread1" }),
        );
        expect(first).toMatchObject({
          spaceId: f.spaceId,
          scope: "bot",
          botId: f.botId,
          memberUserId: null,
          userId: f.userId,
          path: p,
          content: "one",
          revision: 1,
        });
        const second = await f.store.commit(botDoc(f, p, "two"));
        expect(second).toMatchObject({ id: first?.id, content: "two", revision: 2 });
        expect(second!.updatedAt.getTime()).toBeGreaterThanOrEqual(first!.updatedAt.getTime());
        const listed = await f.store.list(f.spaceId, { scope: "bot", botId: f.botId, path: p });
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({ id: first?.id, content: "two", revision: 2 });
        const revisions = await f.store.listRevisions(f.spaceId, { id: first!.id, scope: "bot" });
        expect(revisions.map((r) => [r.revision, r.content])).toEqual([
          [1, "one"],
          [2, "two"],
        ]);
        expect(revisions[0]).toMatchObject({ sourceRunId: "run1", sourceThreadId: "thread1" });
        expect(revisions[1]).toMatchObject({ sourceRunId: null, sourceThreadId: null });
      }));

    it("refuses a save built on a revision that is no longer live", () =>
      withStore(async (f) => {
        const p = path("guarded");
        await expect(
          f.store.commit(botDoc(f, p, "late", { expectedRevision: 1 })),
        ).resolves.toBeUndefined();
        await expect(
          f.store.commit(botDoc(f, p, "one", { expectedRevision: 0 })),
        ).resolves.toMatchObject({ revision: 1 });
        await expect(
          f.store.commit(botDoc(f, p, "two", { expectedRevision: 1 })),
        ).resolves.toMatchObject({ revision: 2 });
        await expect(
          f.store.commit(botDoc(f, p, "stale", { expectedRevision: 1 })),
        ).resolves.toBeUndefined();
        const [doc] = await f.store.list(f.spaceId, { scope: "bot", path: p });
        expect(doc).toMatchObject({ content: "two", revision: 2 });
        const revisions = await f.store.listRevisions(f.spaceId, { id: doc!.id, scope: "bot" });
        expect(revisions.map((r) => r.revision)).toEqual([1, 2]);
      }));

    it("gives every concurrent unconditional save its own revision", () =>
      withStore(async (f) => {
        const p = path("race");
        await f.store.commit(botDoc(f, p, "base"));
        const saved = await Promise.all(
          ["a", "b"].map((content) => f.store.commit(botDoc(f, p, content))),
        );
        expect(saved.map((doc) => doc?.revision).sort()).toEqual([2, 3]);
        const [doc] = await f.store.list(f.spaceId, { scope: "bot", path: p });
        expect(doc?.revision).toBe(3);
        const revisions = await f.store.listRevisions(f.spaceId, { id: doc!.id, scope: "bot" });
        expect(revisions.map((r) => r.revision)).toEqual([1, 2, 3]);
      }));

    it("lists by scope, bot and path, most recently updated first", () =>
      withStore(async (f) => {
        const a = path("a");
        const b = path("b");
        const u = path("u");
        await f.store.commit(botDoc(f, a, "alpha"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await f.store.commit(botDoc(f, b, "beta"));
        await new Promise((resolve) => setTimeout(resolve, 5));
        await f.store.commit(userDoc(f, u, "gamma"));
        const paths = (docs: { path: string }[]) => docs.map((doc) => doc.path);
        expect(paths(await f.store.list(f.spaceId, { scope: "bot", botId: f.botId }))).toEqual([
          b,
          a,
        ]);
        expect(paths(await f.store.list(f.spaceId, { scope: "user" }))).toEqual([u]);
        expect(paths(await f.store.list(f.spaceId))).toEqual([u, b, a]);
        expect(paths(await f.store.list(f.spaceId, { botId: f.botId }))).toEqual([b, a]);
        expect(paths(await f.store.list(f.spaceId, { scope: "bot", path: a }))).toEqual([a]);
        // Saving moves a document to the front.
        await f.store.commit(botDoc(f, a, "alpha 2"));
        expect(paths(await f.store.list(f.spaceId, { scope: "bot" }))).toEqual([a, b]);
        const user = await f.store.list(f.spaceId, { scope: "user" });
        expect(user[0]).toMatchObject({ botId: null, memberUserId: null, userId: f.userId });
      }));

    it("keeps a member's documents apart from the space's and from other members'", () =>
      withStore(async (f) => {
        const p = path("mine");
        const member = (memberUserId: string, content: string, extra = {}) => ({
          spaceId: f.spaceId,
          scope: "member" as const,
          botId: f.botId,
          memberUserId,
          userId: memberUserId,
          path: p,
          content,
          ...extra,
        });
        const first = await f.store.commit(member("member-a", "mine"));
        expect(first).toMatchObject({
          scope: "member",
          botId: f.botId,
          memberUserId: "member-a",
          path: p,
          revision: 1,
        });
        await f.store.commit(member("member-b", "theirs"));
        await expect(f.store.commit(member("member-a", "mine 2"))).resolves.toMatchObject({
          id: first?.id,
          revision: 2,
        });
        const own = await f.store.list(f.spaceId, {
          scope: "member",
          botId: f.botId,
          memberUserId: "member-a",
        });
        expect(own.map((doc) => [doc.content, doc.revision])).toEqual([["mine 2", 2]]);
        const byPath = await f.store.list(f.spaceId, {
          scope: "member",
          botId: f.botId,
          memberUserId: "member-b",
          path: p,
        });
        expect(byPath.map((doc) => doc.content)).toEqual(["theirs"]);
        // Space-wide lists never include member documents.
        expect(await f.store.list(f.spaceId)).toEqual([]);
        const revisions = await f.store.listRevisions(f.spaceId, {
          id: first!.id,
          scope: "member",
        });
        expect(revisions.map((r) => r.revision)).toEqual([1, 2]);
        await expect(f.store.commit(member("member-a", "x", { botId: null }))).rejects.toThrow();
        await expect(
          f.store.remove({
            spaceId: f.spaceId,
            scope: "member",
            botId: f.botId,
            memberUserId: "member-a",
            path: p,
          }),
        ).resolves.toBe(true);
        await expect(
          f.store.list(f.spaceId, { scope: "member", botId: f.botId, memberUserId: "member-b" }),
        ).resolves.toHaveLength(1);
      }));

    it("removes a document with its revisions, optionally only by id", () =>
      withStore(async (f) => {
        const p = path("gone");
        const doc = (await f.store.commit(botDoc(f, p, "one")))!;
        await f.store.commit(botDoc(f, p, "two"));
        const target = { spaceId: f.spaceId, scope: "bot" as const, botId: f.botId, path: p };
        await expect(f.store.remove({ ...target, id: "another-id" })).resolves.toBe(false);
        expect(await f.store.list(f.spaceId, { scope: "bot", path: p })).toHaveLength(1);
        await expect(f.store.remove({ ...target, id: doc.id })).resolves.toBe(true);
        await expect(f.store.remove(target)).resolves.toBe(false);
        expect(await f.store.list(f.spaceId, { scope: "bot", path: p })).toEqual([]);
        expect(await f.store.listRevisions(f.spaceId, { id: doc.id, scope: "bot" })).toEqual([]);
        // The path can be used again, starting over at revision 1.
        await expect(f.store.commit(botDoc(f, p, "again"))).resolves.toMatchObject({ revision: 1 });
      }));

    it("never shows or removes another space's documents", () =>
      withStore(async (f) => {
        const p = path("private");
        const doc = (await f.store.commit(userDoc(f, p, "secret")))!;
        expect(await f.store.list(f.otherSpaceId)).toEqual([]);
        expect(await f.store.list(f.otherSpaceId, { scope: "user", path: p })).toEqual([]);
        await expect(
          f.store.remove({ spaceId: f.otherSpaceId, scope: "user", path: p, id: doc.id }),
        ).resolves.toBe(false);
        expect(await f.store.listRevisions(f.otherSpaceId, { id: doc.id, scope: "user" })).toEqual(
          [],
        );
        expect(await f.store.list(f.spaceId, { scope: "user", path: p })).toHaveLength(1);
      }));
  });
}
