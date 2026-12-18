import { describe, expect, it } from "vitest";
import type { AccountStore } from "../identity/account-store.js";

type Fixture = {
  store: AccountStore;
  /** A user who can link accounts. Each call returns a different one. */
  newUser: () => Promise<string>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `AccountStore` backend must have. */
export function describeAccountContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`AccountStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const providerAccount = () => `acct-${Math.random().toString(36).slice(2, 10)}`;

    it("creates with null defaults and reads it back", () =>
      withFixture(async (f) => {
        const userId = await f.newUser();
        const created = await f.store.create({
          userId,
          providerId: "credential",
          accountId: providerAccount(),
        });
        expect(created).toMatchObject({
          userId,
          providerId: "credential",
          accessToken: null,
          refreshToken: null,
          idToken: null,
          accessTokenExpiresAt: null,
          refreshTokenExpiresAt: null,
          scope: null,
          password: null,
        });
        expect(created.id).toBeTruthy();
        expect(created.updatedAt).toBeInstanceOf(Date);
        expect(await f.store.get({ userId, id: created.id })).toEqual(created);
      }));

    it("keeps tokens and expiries as given", () =>
      withFixture(async (f) => {
        const userId = await f.newUser();
        const expires = new Date("2031-01-02T03:04:05.000Z");
        const created = await f.store.create({
          userId,
          providerId: "github",
          accountId: providerAccount(),
          accessToken: "at",
          refreshToken: "rt",
          accessTokenExpiresAt: expires,
          scope: "read:user",
        });
        const read = await f.store.get({ userId, id: created.id });
        expect(read).toMatchObject({
          accessToken: "at",
          refreshToken: "rt",
          scope: "read:user",
          refreshTokenExpiresAt: null,
        });
        expect(read?.accessTokenExpiresAt?.getTime()).toBe(expires.getTime());
      }));

    it("does not show another user's account", () =>
      withFixture(async (f) => {
        const [owner, other] = [await f.newUser(), await f.newUser()];
        const created = await f.store.create({
          userId: owner,
          providerId: "credential",
          accountId: providerAccount(),
        });
        expect(await f.store.get({ userId: other, id: created.id })).toBeNull();
        expect(
          await f.store.update({ userId: other, id: created.id, changes: { scope: "x" } }),
        ).toBeNull();
        expect(await f.store.remove({ userId: other, id: created.id })).toBe(false);
        expect(await f.store.get({ userId: owner, id: created.id })).toMatchObject({ scope: null });
      }));

    it("lists a user's accounts by id and no one else's", () =>
      withFixture(async (f) => {
        const [owner, other] = [await f.newUser(), await f.newUser()];
        const mine = [
          await f.store.create({
            userId: owner,
            providerId: "credential",
            accountId: providerAccount(),
          }),
          await f.store.create({
            userId: owner,
            providerId: "google",
            accountId: providerAccount(),
          }),
        ];
        await f.store.create({ userId: other, providerId: "google", accountId: providerAccount() });
        const listed = await f.store.listForUser({ userId: owner });
        expect(listed.map((a) => a.id)).toEqual(mine.map((a) => a.id).sort());
        expect(await f.store.listForUser({ userId: await f.newUser() })).toEqual([]);
      }));

    it("updates fields, clears them with null and refreshes updatedAt", () =>
      withFixture(async (f) => {
        const userId = await f.newUser();
        const created = await f.store.create({
          userId,
          providerId: "github",
          accountId: providerAccount(),
          accessToken: "old",
          scope: "a",
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        const updated = await f.store.update({
          userId,
          id: created.id,
          changes: { accessToken: "new", scope: null },
        });
        expect(updated).toMatchObject({ accessToken: "new", scope: null, providerId: "github" });
        expect(updated!.updatedAt.getTime()).toBeGreaterThan(created.updatedAt.getTime());
        expect(await f.store.get({ userId, id: created.id })).toEqual(updated);
        expect(await f.store.update({ userId, id: "missing", changes: { scope: "x" } })).toBeNull();
      }));

    it("removes an account once and drops it from the list", () =>
      withFixture(async (f) => {
        const userId = await f.newUser();
        const created = await f.store.create({
          userId,
          providerId: "credential",
          accountId: providerAccount(),
        });
        expect(await f.store.remove({ userId, id: created.id })).toBe(true);
        expect(await f.store.remove({ userId, id: created.id })).toBe(false);
        expect(await f.store.get({ userId, id: created.id })).toBeNull();
        expect(await f.store.listForUser({ userId })).toEqual([]);
      }));
  });
}
