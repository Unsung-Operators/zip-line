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
  });
}
