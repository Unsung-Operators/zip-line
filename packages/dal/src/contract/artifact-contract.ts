import { describe, expect, it } from "vitest";
import type { ArtifactStore } from "../files/artifact-store.js";

type Fixture = {
  store: ArtifactStore;
  spaceId: string;
  /** A different space, as the same caller would see it. */
  otherSpaceId: string;
  userId: string;
  /** A bot of `spaceId`, to attach files to. */
  botId: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `ArtifactStore` backend must have, including space isolation. */
export function describeArtifactContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ArtifactStore contract: ${name}`, () => {
    async function withStore(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const file = (f: Fixture, storageKey: string, extra: Record<string, unknown> = {}) => ({
      spaceId: f.spaceId,
      userId: f.userId,
      name: "notes.png",
      mimeType: "image/png",
      size: 12,
      hash: "abc",
      storageKey,
      ...extra,
    });

    it("creates an artifact with defaults and reads it back by id", () =>
      withStore(async (f) => {
        const created = await f.store.create(file(f, "k/1"));
        expect(created).toMatchObject({
          spaceId: f.spaceId,
          userId: f.userId,
          botId: null,
          groupId: null,
          runId: null,
          memberUserId: null,
          description: null,
          rootArtifactId: null,
          version: 1,
          name: "notes.png",
          mimeType: "image/png",
          size: 12,
          hash: "abc",
          storageKey: "k/1",
        });
        expect(created.id).toBeTruthy();
        const found = await f.store.get(f.spaceId, created.id);
        expect(found).toMatchObject({ id: created.id, storageKey: "k/1", version: 1 });
        expect(found?.createdAt.getTime()).toBe(created.createdAt.getTime());
        await expect(f.store.get(f.spaceId, "missing-id")).resolves.toBeUndefined();
      }));

    it("keeps the optional fields it was given", () =>
      withStore(async (f) => {
        const root = await f.store.create(file(f, "k/root"));
        const created = await f.store.create(
          file(f, "k/2", {
            botId: f.botId,
            memberUserId: f.userId,
            description: "a screenshot",
            rootArtifactId: root.id,
            version: 2,
          }),
        );
        expect(created).toMatchObject({
          botId: f.botId,
          memberUserId: f.userId,
          description: "a screenshot",
          rootArtifactId: root.id,
          version: 2,
        });
        await expect(f.store.get(f.spaceId, created.id)).resolves.toMatchObject({
          botId: f.botId,
          rootArtifactId: root.id,
          version: 2,
        });
      }));

    it("getMany returns the space's artifacts among the ids and skips the rest", () =>
      withStore(async (f) => {
        const a = await f.store.create(file(f, "k/a"));
        const b = await f.store.create(file(f, "k/b"));
        const rows = await f.store.getMany(f.spaceId, [a.id, "missing-id", b.id, a.id]);
        expect(rows.map((row) => row.storageKey).sort()).toEqual(["k/a", "k/b"]);
        await expect(f.store.getMany(f.spaceId, [])).resolves.toEqual([]);
        await expect(f.store.getMany(f.otherSpaceId, [a.id, b.id])).resolves.toEqual([]);
      }));

    it("does not show or remove an artifact to another space", () =>
      withStore(async (f) => {
        const created = await f.store.create(file(f, "k/c"));
        await expect(f.store.get(f.otherSpaceId, created.id)).resolves.toBeUndefined();
        await expect(f.store.remove(f.otherSpaceId, created.id)).resolves.toBeUndefined();
        await expect(f.store.get(f.spaceId, created.id)).resolves.toMatchObject({ id: created.id });
      }));

    it("removes an artifact once and returns what it removed", () =>
      withStore(async (f) => {
        const created = await f.store.create(file(f, "k/d"));
        await expect(f.store.remove(f.spaceId, created.id)).resolves.toMatchObject({
          id: created.id,
          storageKey: "k/d",
        });
        await expect(f.store.get(f.spaceId, created.id)).resolves.toBeUndefined();
        await expect(f.store.remove(f.spaceId, created.id)).resolves.toBeUndefined();
      }));

    const hidden = ["application/x-hidden"];
    const sorted = (rows: { name: string }[]) => rows.map((row) => row.name).sort();

    it("lists a bot's own files for the viewer, without hidden types or others' private files", () =>
      withStore(async (f) => {
        const mine = { botId: f.botId, memberUserId: f.userId };
        await f.store.create(file(f, "k/l1", { name: "shared.png", botId: f.botId }));
        await f.store.create(file(f, "k/l2", { name: "private.png", ...mine }));
        await f.store.create(
          file(f, "k/l3", { name: "theirs.png", botId: f.botId, memberUserId: "someone-else" }),
        );
        await f.store.create(
          file(f, "k/l4", { name: "app.html", botId: f.botId, mimeType: hidden[0] }),
        );
        const filter = { viewerUserId: f.userId, excludeMimeTypes: hidden };
        const rows = await f.store.listForBot(f.spaceId, f.botId, filter);
        expect(sorted(rows)).toEqual(["private.png", "shared.png"]);
        await expect(f.store.listForBot(f.otherSpaceId, f.botId, filter)).resolves.toEqual([]);
        const other = await f.store.listForBot(f.spaceId, f.botId, {
          ...filter,
          viewerUserId: "someone-else",
        });
        expect(sorted(other)).toEqual(["shared.png", "theirs.png"]);
      }));

    it("lists a family newest first from any member, and only to a viewer who may see it", () =>
      withStore(async (f) => {
        const root = await f.store.create(file(f, "k/f1", { name: "doc.md", botId: f.botId }));
        const v2 = await f.store.create(
          file(f, "k/f2", { name: "doc.md", rootArtifactId: root.id, version: 2 }),
        );
        const v3 = await f.store.create(
          file(f, "k/f3", { name: "doc.md", rootArtifactId: root.id, version: 3 }),
        );
        await f.store.create(file(f, "k/f4", { name: "other.md" }));
        const filter = { viewerUserId: f.userId, excludeMimeTypes: hidden };
        for (const anchor of [root.id, v2.id, v3.id]) {
          const rows = await f.store.listFamily(f.spaceId, anchor, filter);
          expect(rows?.map((row) => row.version)).toEqual([3, 2, 1]);
        }
        await expect(f.store.listFamily(f.spaceId, "missing-id", filter)).resolves.toBeUndefined();
        await expect(f.store.listFamily(f.otherSpaceId, root.id, filter)).resolves.toBeUndefined();
        await f.store.remove(f.spaceId, v2.id);
        const after = await f.store.listFamily(f.spaceId, root.id, filter);
        expect(after?.map((row) => row.version)).toEqual([3, 1]);
      }));

    it("hides a private or hidden-type anchor, and a family's other members' private versions", () =>
      withStore(async (f) => {
        const priv = await f.store.create(file(f, "k/p1", { memberUserId: "someone-else" }));
        const app = await f.store.create(file(f, "k/p2", { mimeType: hidden[0] }));
        const root = await f.store.create(file(f, "k/p3", { name: "n.md" }));
        await f.store.create(
          file(f, "k/p4", {
            name: "n.md",
            rootArtifactId: root.id,
            version: 2,
            memberUserId: "someone-else",
          }),
        );
        const filter = { viewerUserId: f.userId, excludeMimeTypes: hidden };
        await expect(f.store.listFamily(f.spaceId, priv.id, filter)).resolves.toBeUndefined();
        await expect(f.store.listFamily(f.spaceId, app.id, filter)).resolves.toBeUndefined();
        const rows = await f.store.listFamily(f.spaceId, root.id, filter);
        expect(rows?.map((row) => row.version)).toEqual([1]);
      }));
  });
}
