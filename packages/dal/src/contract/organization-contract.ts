import { describe, expect, it } from "vitest";
import type { OrganizationStore } from "../identity/organization-store.js";

type Fixture = { store: OrganizationStore; cleanup?: () => Promise<void> };

/** The behaviour every `OrganizationStore` backend must have. */
export function describeOrganizationContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`OrganizationStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const slug = () => `org-${Math.random().toString(36).slice(2, 12)}`;

    it("creates with defaults and reads it by id and slug", () =>
      withFixture(async (f) => {
        const input = { name: "Acme", slug: slug() };
        const created = await f.store.create(input);
        expect(created).toMatchObject({
          ...input,
          logo: null,
          metadata: null,
          allowedDomains: [],
        });
        expect(created!.id).toBeTruthy();
        expect(await f.store.get({ id: created!.id })).toEqual(created);
        expect(await f.store.getBySlug({ slug: input.slug })).toEqual(created);
      }));

    it("keeps the given id, creation time, domains and optional fields", () =>
      withFixture(async (f) => {
        const id = `org${Math.random().toString(36).slice(2, 12)}`;
        const createdAt = new Date("2030-05-06T07:08:09.000Z");
        const created = await f.store.create({
          id,
          name: "Beta",
          slug: slug(),
          logo: "https://example.invalid/l.png",
          metadata: '{"a":1}',
          allowedDomains: ["example.com", "example.org"],
          createdAt,
        });
        expect(created).toMatchObject({
          id,
          logo: "https://example.invalid/l.png",
          metadata: '{"a":1}',
          allowedDomains: ["example.com", "example.org"],
        });
        expect(created!.createdAt.getTime()).toBe(createdAt.getTime());
      }));

    it("refuses a taken slug and writes nothing", () =>
      withFixture(async (f) => {
        const taken = slug();
        const first = await f.store.create({ name: "One", slug: taken });
        expect(await f.store.create({ name: "Two", slug: taken })).toBeNull();
        expect((await f.store.getBySlug({ slug: taken }))?.id).toBe(first!.id);
      }));

    it("reads missing organizations as null", () =>
      withFixture(async (f) => {
        expect(await f.store.get({ id: "missing" })).toBeNull();
        expect(await f.store.getBySlug({ slug: slug() })).toBeNull();
      }));

    it("lists the organizations among the ids and skips unknown ones", () =>
      withFixture(async (f) => {
        const a = await f.store.create({ name: "A", slug: slug() });
        const b = await f.store.create({ name: "B", slug: slug() });
        await f.store.create({ name: "C", slug: slug() });
        const listed = await f.store.listByIds({ ids: [a!.id, b!.id, "missing", a!.id] });
        expect(listed.map((o) => o.id).sort()).toEqual([a!.id, b!.id].sort());
        expect(await f.store.listByIds({ ids: [] })).toEqual([]);
      }));

    it("updates fields, never the slug, and clears with null", () =>
      withFixture(async (f) => {
        const created = await f.store.create({
          name: "Old",
          slug: slug(),
          logo: "l",
          allowedDomains: ["a.com"],
        });
        const updated = await f.store.update({
          id: created!.id,
          changes: { name: "New", logo: null, allowedDomains: [] },
        });
        expect(updated).toMatchObject({
          name: "New",
          logo: null,
          allowedDomains: [],
          slug: created!.slug,
        });
        expect(await f.store.get({ id: created!.id })).toEqual(updated);
        expect(await f.store.getBySlug({ slug: created!.slug })).toEqual(updated);
        expect(await f.store.update({ id: "missing", changes: { name: "x" } })).toBeNull();
      }));
  });
}
