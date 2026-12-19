import { describe, expect, it } from "vitest";
import type { CreditWalletStore } from "../billing/credit-wallet-store.js";

type Fixture = {
  store: CreditWalletStore;
  /** A fresh organization id, unique per call. The wallet is not created. */
  newOrganization: () => Promise<string>;
  /** Puts a balance on the wallet, as the credit ledger does; the store never writes it. */
  seedBalance: (organizationId: string, micros: number) => Promise<void>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `CreditWalletStore` backend must have. */
export function describeCreditWalletContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`CreditWalletStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("has no wallet until one is ensured, then ensures it empty and once", () =>
      withFixture(async ({ store, newOrganization, seedBalance }) => {
        const org = await newOrganization();
        expect(await store.get(org)).toBeNull();
        const wallet = await store.ensure(org);
        expect(wallet).toEqual({
          organizationId: org,
          mode: null,
          balanceMicros: 0,
          pendingCreditCheckout: false,
          byokFreeUntil: null,
          grantSpentAt: null,
        });
        await seedBalance(org, 5_000_000);
        // A second ensure keeps what the wallet already holds.
        expect((await store.ensure(org)).balanceMicros).toBe(5_000_000);
        expect(await store.get(org)).toMatchObject({
          organizationId: org,
          balanceMicros: 5_000_000,
        });
      }));

    it("ensures one wallet when callers race", () =>
      withFixture(async ({ store, newOrganization }) => {
        const org = await newOrganization();
        const wallets = await Promise.all([1, 2, 3, 4].map(() => store.ensure(org)));
        expect(new Set(wallets.map((w) => w.organizationId))).toEqual(new Set([org]));
      }));

    it("chooses own-key funding and clears a pending checkout", () =>
      withFixture(async ({ store, newOrganization }) => {
        const org = await newOrganization();
        await store.markCheckoutPending(org);
        expect((await store.get(org))?.pendingCreditCheckout).toBe(true);
        const chosen = await store.chooseFunding(org, "byok");
        expect(chosen).toMatchObject({ mode: "byok", pendingCreditCheckout: false });
        expect(await store.get(org)).toMatchObject({ mode: "byok", pendingCreditCheckout: false });
      }));

    it("counts credits as the funding only while the wallet holds a balance", () =>
      withFixture(async ({ store, newOrganization, seedBalance }) => {
        const empty = await newOrganization();
        expect((await store.chooseFunding(empty, "credits")).mode).toBeNull();
        const funded = await newOrganization();
        await store.ensure(funded);
        await seedBalance(funded, 1_000_000);
        expect((await store.chooseFunding(funded, "credits")).mode).toBe("credits");
        // Going back to credits with no choice made before also replaces own-key funding.
        await store.chooseFunding(funded, "byok");
        expect((await store.chooseFunding(funded, "credits")).mode).toBe("credits");
        // An emptied wallet falls back to no funding rather than keeping the old choice.
        await seedBalance(funded, 0);
        expect((await store.chooseFunding(funded, "credits")).mode).toBeNull();
      }));

    it("activates credits for a funded wallet with no funding, once", () =>
      withFixture(async ({ store, newOrganization, seedBalance }) => {
        const org = await newOrganization();
        expect(await store.activateFunded(org, { afterPurchase: false })).toEqual({
          firstActivation: false,
        });
        expect((await store.get(org))?.mode).toBeNull();
        await seedBalance(org, 2_000_000);
        await store.markCheckoutPending(org);
        expect(await store.activateFunded(org, { afterPurchase: false })).toEqual({
          firstActivation: true,
        });
        expect(await store.get(org)).toMatchObject({
          mode: "credits",
          pendingCreditCheckout: false,
        });
        expect(await store.activateFunded(org, { afterPurchase: false })).toEqual({
          firstActivation: false,
        });
      }));

    it("moves a pending checkout to credits only after a purchase was seen", () =>
      withFixture(async ({ store, newOrganization, seedBalance }) => {
        const org = await newOrganization();
        await store.chooseFunding(org, "byok");
        await seedBalance(org, 3_000_000);
        await store.markCheckoutPending(org);
        expect(await store.activateFunded(org, { afterPurchase: false })).toEqual({
          firstActivation: false,
        });
        expect(await store.get(org)).toMatchObject({ mode: "byok", pendingCreditCheckout: true });
        expect(await store.activateFunded(org, { afterPurchase: true })).toEqual({
          firstActivation: false,
        });
        expect(await store.get(org)).toMatchObject({
          mode: "credits",
          pendingCreditCheckout: false,
        });
      }));

    it("keeps one organization's wallet apart from another's", () =>
      withFixture(async ({ store, newOrganization, seedBalance }) => {
        const a = await newOrganization();
        const b = await newOrganization();
        await store.ensure(b);
        await seedBalance(a, 1_000_000);
        await store.chooseFunding(a, "byok");
        expect(await store.get(b)).toMatchObject({ mode: null, balanceMicros: 0 });
      }));

    it("records the first grant spend for exactly one caller", () =>
      withFixture(async ({ store, newOrganization }) => {
        const org = await newOrganization();
        expect((await store.ensure(org)).grantSpentAt).toBeNull();
        const claims = await Promise.all([1, 2, 3].map(() => store.claimGrantSpent(org)));
        expect(claims.filter(Boolean)).toHaveLength(1);
        expect((await store.get(org))?.grantSpentAt).toBeInstanceOf(Date);
        expect(await store.claimGrantSpent(org)).toBe(false);
      }));
  });
}
