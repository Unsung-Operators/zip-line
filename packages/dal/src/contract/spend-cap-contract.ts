import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { SpendCapStore } from "../speech/spend-cap-store.js";

type Fixture = {
  store: SpendCapStore;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `SpendCapStore` backend must have. */
export function describeSpendCapContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`SpendCapStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture, org: string) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture, `org${randomUUID().replaceAll("-", "")}`);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const charge = (f: Fixture, org: string, cost: number, cap: number, period = "2026-12") =>
      f.store.charge({ organizationId: org, period, costMicros: cost, capMicros: cap });

    it("reads zero before anything is charged", () =>
      withFixture(async (f, org) => {
        expect(await f.store.spent(org, "2026-12")).toBe(0);
      }));

    it("adds a charge that fits and reports the new total", () =>
      withFixture(async (f, org) => {
        expect(await charge(f, org, 300, 1000)).toEqual({ allowed: true, spentMicros: 300 });
        expect(await charge(f, org, 200, 1000)).toEqual({ allowed: true, spentMicros: 500 });
        expect(await f.store.spent(org, "2026-12")).toBe(500);
      }));

    it("allows a charge that lands exactly on the cap, then rejects any more", () =>
      withFixture(async (f, org) => {
        expect(await charge(f, org, 600, 1000)).toEqual({ allowed: true, spentMicros: 600 });
        expect(await charge(f, org, 400, 1000)).toEqual({ allowed: true, spentMicros: 1000 });
        expect(await charge(f, org, 1, 1000)).toEqual({ allowed: false });
        expect(await f.store.spent(org, "2026-12")).toBe(1000);
      }));

    it("rejects a charge that would pass the cap and changes nothing", () =>
      withFixture(async (f, org) => {
        await charge(f, org, 700, 1000);
        expect(await charge(f, org, 301, 1000)).toEqual({ allowed: false });
        expect(await f.store.spent(org, "2026-12")).toBe(700);
        // A smaller one still fits afterwards.
        expect(await charge(f, org, 300, 1000)).toEqual({ allowed: true, spentMicros: 1000 });
      }));

    it("rejects a first charge larger than the cap without creating a total", () =>
      withFixture(async (f, org) => {
        expect(await charge(f, org, 1001, 1000)).toEqual({ allowed: false });
        expect(await f.store.spent(org, "2026-12")).toBe(0);
        expect(await charge(f, org, 1000, 1000)).toEqual({ allowed: true, spentMicros: 1000 });
      }));

    it("accepts a zero charge, even with the cap spent", () =>
      withFixture(async (f, org) => {
        await charge(f, org, 1000, 1000);
        expect(await charge(f, org, 0, 1000)).toEqual({ allowed: true, spentMicros: 1000 });
      }));

    it("checks the cap given with each charge, so a lowered cap rejects", () =>
      withFixture(async (f, org) => {
        await charge(f, org, 800, 1000);
        expect(await charge(f, org, 1, 500)).toEqual({ allowed: false });
        expect(await f.store.spent(org, "2026-12")).toBe(800);
      }));

    it("keeps each period and each organization separate", () =>
      withFixture(async (f, org) => {
        const other = `${org}-other`;
        await charge(f, org, 1000, 1000, "2026-12");
        expect(await charge(f, org, 500, 1000, "2027-01")).toEqual({
          allowed: true,
          spentMicros: 500,
        });
        expect(await charge(f, other, 1000, 1000, "2026-12")).toEqual({
          allowed: true,
          spentMicros: 1000,
        });
        expect(await f.store.spent(org, "2026-12")).toBe(1000);
        expect(await f.store.spent(org, "2027-01")).toBe(500);
      }));

    it("never overspends under concurrent charges", () =>
      withFixture(async (f, org) => {
        const results = await Promise.all(
          Array.from({ length: 20 }, () => charge(f, org, 100, 1000)),
        );
        expect(results.filter((r) => r.allowed)).toHaveLength(10);
        expect(results.filter((r) => !r.allowed)).toHaveLength(10);
        expect(await f.store.spent(org, "2026-12")).toBe(1000);
      }));

    it("refuses amounts it cannot store exactly", () =>
      withFixture(async (f, org) => {
        await expect(charge(f, org, -1, 1000)).rejects.toThrow(RangeError);
        await expect(charge(f, org, 1.5, 1000)).rejects.toThrow(RangeError);
        await expect(charge(f, org, 1, Number.NaN)).rejects.toThrow(RangeError);
        await expect(charge(f, org, Number.MAX_SAFE_INTEGER + 1, 1000)).rejects.toThrow(RangeError);
        expect(await f.store.spent(org, "2026-12")).toBe(0);
      }));
  });
}
