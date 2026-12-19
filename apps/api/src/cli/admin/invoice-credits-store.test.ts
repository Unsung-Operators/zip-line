import type { CreditEntry, CreditLedgerStore, CreditLot, CreditWalletStore } from "@rakazo/dal";
import { describe, expect, it } from "vitest";
import { invoiceCreditsOnStores } from "./invoice-credits-store.js";

const org = "org_fixture";
const day = (n: number) => new Date(Date.UTC(2030, 0, n));
const lot = (over: Partial<CreditLot>): CreditLot => ({
  id: "lot",
  organizationId: org,
  amountMicros: 0,
  availableMicros: 0,
  usedMicros: 0,
  expiredMicros: 0,
  expiresAt: null,
  createdAt: day(1),
  ...over,
});
const entry = (over: Partial<CreditEntry>): CreditEntry => ({
  id: "e",
  organizationId: org,
  source: "call",
  amountMicros: 0,
  pending: false,
  callId: "c",
  attribution: {},
  providerRequestId: null,
  reconciliationState: null,
  reconciliationAttempts: 0,
  nextReconcileAt: null,
  revision: 0,
  disputedMicros: 0,
  createdAt: day(5),
  ...over,
});

function stores(options: {
  balance: number | null;
  lots: CreditLot[];
  entries: CreditEntry[];
  purchase?: CreditLot;
}) {
  const ledger = {
    lotOfSource: async () => options.purchase ?? null,
    listLots: async () => options.lots,
    listEntries: async (_org: string, { before, limit = 50 }: { before?: Date; limit?: number }) =>
      options.entries
        .filter(({ createdAt }) => !before || createdAt < before)
        .toSorted((a, b) => b.createdAt.getTime() - a.createdAt.getTime())
        .slice(0, limit),
  } as unknown as CreditLedgerStore;
  const wallet = {
    get: async () => (options.balance === null ? null : { balanceMicros: options.balance }),
  } as unknown as CreditWalletStore;
  return { ledger, wallet };
}

const refund = { creditPurchaseId: "in_1", createdAt: day(2).toISOString() };

describe("invoice credit summary on the stores", () => {
  it("is null without a wallet", async () => {
    expect(
      await invoiceCreditsOnStores(stores({ balance: null, lots: [], entries: [] }), org, refund),
    ).toBeNull();
  });

  it("sums spend by model since the purchase, biggest first, and ignores earlier calls", async () => {
    const purchase = lot({ amountMicros: 10_000_000, usedMicros: 3_000_000, createdAt: day(3) });
    const summary = await invoiceCreditsOnStores(
      stores({
        balance: 7_000_000,
        purchase,
        lots: [lot({ availableMicros: 7_000_000, expiresAt: day(1) })],
        entries: [
          entry({ amountMicros: -1_000_000, attribution: { model: "a" }, createdAt: day(4) }),
          entry({ amountMicros: -2_000_000, attribution: { model: "b" }, createdAt: day(5) }),
          entry({ amountMicros: -500_000, attribution: { model: "a" }, createdAt: day(6) }),
          entry({ amountMicros: -9_000_000, attribution: { model: "old" }, createdAt: day(2) }),
          entry({ amountMicros: -9_000_000, callId: null, createdAt: day(7) }),
        ],
      }),
      org,
      refund,
      day(10),
    );
    expect(summary?.byModel).toEqual([
      { model: "b", micros: 2_000_000n },
      { model: "a", micros: 1_500_000n },
    ]);
    expect(summary?.fromInvoiceMicros).toBe(10_000_000n);
    expect(summary?.usedMicros).toBe(3_000_000n);
    expect(summary?.usageKnown).toBe(true);
    // The one open lot lapsed on day 1 but is not marked expired yet, so it leaves the balance.
    expect(summary?.balanceMicros).toBe(0n);
  });

  it("reads many pages of entries", async () => {
    const entries = Array.from({ length: 450 }, (_, index) =>
      entry({
        id: `e${index}`,
        amountMicros: -1,
        attribution: { model: "m" },
        createdAt: new Date(day(3).getTime() + index * 1000),
      }),
    );
    const summary = await invoiceCreditsOnStores(
      stores({ balance: 0, lots: [], entries }),
      org,
      refund,
    );
    expect(summary?.byModel).toEqual([{ model: "m", micros: 450n }]);
  });

  it("flags a purchase that has an entry but no lot as unknown usage", async () => {
    const summary = await invoiceCreditsOnStores(
      stores({
        balance: 5,
        lots: [],
        entries: [
          entry({ source: "purchase:in_1", amountMicros: 9, callId: null, createdAt: day(3) }),
        ],
      }),
      org,
      refund,
    );
    expect(summary?.usageKnown).toBe(false);
    expect(summary?.fromInvoiceMicros).toBe(9n);
  });
});
