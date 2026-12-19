import { describe, expect, it } from "vitest";
import type { SpaceMembershipStore } from "../spaces/space-membership-store.js";

type Fixture = {
  store: SpaceMembershipStore;
  /** A space with exactly one member, its owner. */
  space: { spaceId: string; ownerId: string; ownerRole: string };
  /** A different space (another organization) with its own single member. */
  other: { spaceId: string; ownerId: string };
  /** A user who belongs to no space, and an id of a space that does not exist. */
  stranger: string;
  missingSpaceId: string;
  /** Makes a new user a member of `space` with `role`, and returns their id. */
  addMember: (role: string) => Promise<string>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `SpaceMembershipStore` backend must have, including tenant isolation. */
export function describeSpaceMembershipContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`SpaceMembershipStore contract: ${name}`, () => {
    async function withSpace(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("lists the spaces a user belongs to, and none for someone who belongs to no space", () =>
      withSpace(async ({ store, space, other, stranger }) => {
        expect(await store.spacesOf(space.ownerId)).toContain(space.spaceId);
        expect(await store.spacesOf(space.ownerId)).not.toContain(other.spaceId);
        expect(await store.spacesOf(other.ownerId)).toContain(other.spaceId);
        await expect(store.spacesOf(stranger)).resolves.toEqual([]);
      }));

    it("returns a member's role, and nothing for someone who is not a member", () =>
      withSpace(async ({ store, space, stranger, missingSpaceId }) => {
        await expect(store.get({ spaceId: space.spaceId, userId: space.ownerId })).resolves.toEqual(
          {
            userId: space.ownerId,
            role: space.ownerRole,
          },
        );
        await expect(
          store.get({ spaceId: space.spaceId, userId: stranger }),
        ).resolves.toBeUndefined();
        await expect(
          store.get({ spaceId: missingSpaceId, userId: space.ownerId }),
        ).resolves.toBeUndefined();
      }));

    it("does not let one space's members through into another space", () =>
      withSpace(async ({ store, space, other }) => {
        await expect(
          store.get({ spaceId: other.spaceId, userId: space.ownerId }),
        ).resolves.toBeUndefined();
        await expect(
          store.get({ spaceId: space.spaceId, userId: other.ownerId }),
        ).resolves.toBeUndefined();
        const members = await store.list(space.spaceId);
        expect(members.map((m) => m.userId)).toEqual([space.ownerId]);
        expect((await store.list(other.spaceId)).map((m) => m.userId)).toEqual([other.ownerId]);
      }));

    it("is shared only once a second person belongs", () =>
      withSpace(async ({ store, space, other, addMember, missingSpaceId }) => {
        await expect(store.isShared(space.spaceId)).resolves.toBe(false);
        await expect(store.isShared(missingSpaceId)).resolves.toBe(false);
        const added = await addMember("member");
        await expect(store.isShared(space.spaceId)).resolves.toBe(true);
        await expect(store.isShared(other.spaceId)).resolves.toBe(false);
        await expect(store.get({ spaceId: space.spaceId, userId: added })).resolves.toEqual({
          userId: added,
          role: "member",
        });
        const members = await store.list(space.spaceId);
        expect(members.map((m) => m.userId).sort()).toEqual([space.ownerId, added].sort());
      }));

    it("lists no members for a space that does not exist", () =>
      withSpace(async ({ store, missingSpaceId }) => {
        await expect(store.list(missingSpaceId)).resolves.toEqual([]);
      }));
  });
}
