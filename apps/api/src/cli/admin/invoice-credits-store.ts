import type { CreditLedgerStore, CreditWalletStore } from "@rakazo/dal";

const PAGE = 200;
const MAX_PAGES = 500;

/**
 * The credit summary of `billing refund` from the DAL stores (`CREDIT_LEDGER_MODE=dal`), in the
 * same shape the Prisma path returns. The balance leaves out credits that lapsed but are not
 * marked expired yet, by the same rule as `unexpiredCreditAccount`.
 */
export async function invoiceCreditsOnStores(
  stores: { ledger: CreditLedgerStore; wallet: CreditWalletStore },
  organizationId: string,
  refund: { creditPurchaseId: string; createdAt: string },
  now = new Date(),
) {
  const { ledger, wallet } = stores;
  const account = await wallet.get(organizationId);
  if (!account) return null;
  const purchaseSource = `purchase:${refund.creditPurchaseId}`;
  const [lot, lots] = await Promise.all([
    ledger.lotOfSource(organizationId, purchaseSource),
    ledger.listLots(organizationId),
  ]);
  const live = lots.filter(({ availableMicros }) => availableMicros > 0);
  const sum = (items: typeof live) =>
    items.reduce((total, { availableMicros }) => total + availableMicros, 0);
  const funded = Math.max(account.balanceMicros, 0);
  const unsynced = sum(live) - funded;
  const lapsed = sum(live.filter(({ expiresAt }) => expiresAt !== null && expiresAt <= now));
  const expiring = Math.max(lapsed - Math.max(unsynced, 0), 0);

  // The purchase is recorded once the payment settles, which can be well after the invoice date.
  const since = lot?.createdAt ?? new Date(refund.createdAt);
  // A purchase from before credit lots existed has an entry and no lot yet (Postgres only).
  let lotless: number | null = null;
  const byModel = new Map<string, number>();
  let before: Date | undefined;
  for (let page = 0; ; page += 1) {
    if (page === MAX_PAGES) throw new Error("Too many credit entries to summarize.");
    const entries = await ledger.listEntries(organizationId, { before, limit: PAGE });
    for (const entry of entries) {
      if (!lot && entry.source === purchaseSource) lotless = entry.amountMicros;
      // Holds for calls still running count too: the balance already excludes them.
      if (entry.callId === null || entry.createdAt < since) continue;
      const model = entry.attribution.model ?? "unknown";
      byModel.set(model, (byModel.get(model) ?? 0) - entry.amountMicros);
    }
    const oldest = entries.at(-1);
    if (entries.length < PAGE || !oldest || oldest.createdAt < since) break;
    before = oldest.createdAt;
  }
  return {
    usageKnown: lotless === null || lotless === 0,
    fromInvoiceMicros: BigInt(lot?.amountMicros ?? lotless ?? 0),
    usedMicros: BigInt(lot?.usedMicros ?? 0),
    expiredMicros: BigInt(
      lot?.expiresAt && lot.expiresAt <= now
        ? lot.amountMicros - lot.usedMicros
        : (lot?.expiredMicros ?? 0),
    ),
    balanceMicros: BigInt(account.balanceMicros - expiring),
    byModel: [...byModel]
      .map(([model, micros]) => ({ model, micros: BigInt(micros) }))
      .filter(({ micros }) => micros > 0n)
      .toSorted((a, b) => Number(b.micros - a.micros)),
  };
}
