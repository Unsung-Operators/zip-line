import { describe, expect, it } from "vitest";
import type { McpServerStore } from "../integrations/mcp-server-store.js";

type Owner = { spaceId: string; userId: string };

type Fixture = {
  store: McpServerStore;
  /** A space and a member in it. Each call returns a different one. */
  newOwner: () => Promise<Owner>;
  /** A stored secret the owner can attach, when the backend checks the reference. */
  newSecret?: (owner: Owner) => Promise<string>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `McpServerStore` backend must have. */
export function describeMcpServerContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`McpServerStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const slug = () => `srv-${Math.random().toString(36).slice(2, 10)}`;
    const remote = (owner: Owner, over: Record<string, unknown> = {}) => ({
      ...owner,
      slug: slug(),
      name: "Docs",
      transport: "streamable_http",
      endpoint: "https://example.invalid/mcp",
      ...over,
    });

    it("creates with the column defaults and reads it back", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const input = remote(owner);
        const created = await f.store.create(input);
        expect(created).toMatchObject({
          ...input,
          organizationId: null,
          description: "",
          command: null,
          args: [],
          hasArgs: false,
          env: {},
          files: {},
          headers: {},
          secretId: null,
          accountOfId: null,
          installId: null,
          enabled: true,
          verbatimResults: false,
          allSpaces: false,
          allBots: false,
          revision: 1,
        });
        expect(created?.createdAt).toBeInstanceOf(Date);
        expect(await f.store.get({ ...owner, id: created!.id })).toEqual(created);
      }));

    it("keeps the fields it is given, JSON included", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create(
          remote(owner, {
            description: "Search",
            headers: { Authorization: true },
            env: { REGION: "eu" },
            allBots: true,
            verbatimResults: true,
          }),
        );
        expect(created).toMatchObject({
          description: "Search",
          headers: { Authorization: true },
          env: { REGION: "eu" },
          allBots: true,
          verbatimResults: true,
        });
        expect(await f.store.get({ ...owner, id: created!.id })).toEqual(created);
      }));

    it("refuses a slug the member already has, and allows it for another member", () =>
      withFixture(async (f) => {
        const [one, two] = [await f.newOwner(), await f.newOwner()];
        const first = await f.store.create(remote(one, { slug: "shared-slug" }));
        expect(first).not.toBeNull();
        expect(
          await f.store.create(remote(one, { slug: "shared-slug", name: "Other" })),
        ).toBeNull();
        expect(await f.store.listForOwner(one)).toEqual([first]);
        expect(await f.store.create(remote(two, { slug: "shared-slug" }))).not.toBeNull();
      }));

    it("reads a server only for its own member", () =>
      withFixture(async (f) => {
        const [one, two] = [await f.newOwner(), await f.newOwner()];
        const created = await f.store.create(remote(one));
        expect(await f.store.get({ ...two, id: created!.id })).toBeNull();
        expect(await f.store.get({ ...one, id: "no-such-server" })).toBeNull();
        expect(await f.store.listByIds({ ...two, ids: [created!.id] })).toEqual([]);
        expect(await f.store.listForOwner(two)).toEqual([]);
      }));

    it("lists by id and for the owner, leaving out what is not theirs", () =>
      withFixture(async (f) => {
        const [one, two] = [await f.newOwner(), await f.newOwner()];
        const [a, b, c] = [
          await f.store.create(remote(one)),
          await f.store.create(remote(one)),
          await f.store.create(remote(one)),
        ];
        const foreign = await f.store.create(remote(two));
        const ids = [a!.id, c!.id, foreign!.id, "no-such-server", a!.id];
        const listed = await f.store.listByIds({ ...one, ids });
        expect(listed.map((row) => row.id).sort()).toEqual([a!.id, c!.id].sort());
        expect(await f.store.listByIds({ ...one, ids: [] })).toEqual([]);
        const all = await f.store.listForOwner(one);
        expect(all.map((row) => row.id)).toEqual([a!.id, b!.id, c!.id].sort());
      }));

    it("changes fields, bumps the revision and keeps the slug", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create(remote(owner));
        // A relational backend needs the secret to exist; others take any id.
        const secretId = (await f.newSecret?.(owner)) ?? "secret-1";
        const updated = await f.store.update({
          ...owner,
          id: created!.id,
          changes: { name: "Renamed", enabled: false, secretId, hasArgs: true },
        });
        expect(updated).toMatchObject({
          id: created!.id,
          slug: created!.slug,
          name: "Renamed",
          enabled: false,
          secretId,
          hasArgs: true,
          endpoint: created!.endpoint,
          revision: 2,
        });
        expect(updated!.updatedAt.getTime()).toBeGreaterThanOrEqual(created!.updatedAt.getTime());
        expect(await f.store.get({ ...owner, id: created!.id })).toEqual(updated);
        const cleared = await f.store.update({
          ...owner,
          id: created!.id,
          changes: { secretId: null, headers: { X: true } },
        });
        expect(cleared).toMatchObject({ secretId: null, headers: { X: true }, revision: 3 });
      }));

    it("applies an update only at the expected revision", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create(remote(owner));
        const id = created!.id;
        expect(
          await f.store.update({ ...owner, id, changes: { name: "Stale" }, expectedRevision: 7 }),
        ).toBeNull();
        expect((await f.store.get({ ...owner, id }))?.name).toBe("Docs");
        expect(
          await f.store.update({ ...owner, id, changes: { name: "Fresh" }, expectedRevision: 1 }),
        ).toMatchObject({ name: "Fresh", revision: 2 });
        // The same revision again: a second writer loses.
        expect(
          await f.store.update({ ...owner, id, changes: { name: "Late" }, expectedRevision: 1 }),
        ).toBeNull();
      }));

    it("does not update a missing server or another member's", () =>
      withFixture(async (f) => {
        const [one, two] = [await f.newOwner(), await f.newOwner()];
        const created = await f.store.create(remote(one));
        expect(
          await f.store.update({ ...two, id: created!.id, changes: { name: "Hijacked" } }),
        ).toBeNull();
        expect(
          await f.store.update({ ...one, id: "no-such-server", changes: { name: "Ghost" } }),
        ).toBeNull();
        expect((await f.store.get({ ...one, id: created!.id }))?.name).toBe("Docs");
      }));
  });
}
