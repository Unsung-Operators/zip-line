import type { BillingCreditPurchase } from "@rakazo/adapter-kit";
import { useCreditStores } from "@rakazo/adapters";
import type * as DalModule from "@rakazo/dal";
import type { CreditLedgerStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { reconcileCreditPurchase, syncCreditPurchases } from "@rakazo/db";

/** The ledger store when `CREDIT_LEDGER_MODE=dal`; credit purchases follow it, else Prisma. */
let ledgerStore: CreditLedgerStore | undefined;

/**
 * CREDIT_WALLET_MODE=dal and CREDIT_LEDGER_MODE=dal put the model-credit wallet and ledger on the
 * stores of DB_BACKEND, resolved at startup. Both must agree on where the balance lives, so the
 * ledger needs the wallet on the DAL too. The callers (model-credit observer, paid-service tools,
 * usage settlement) follow the same flags; unset keeps Prisma.
 */
export function configureCreditStores(
  dal: Pick<DalModule.Dal, "store">,
  dalModule: typeof DalModule,
) {
  const wallet = process.env.CREDIT_WALLET_MODE === "dal";
  const ledger = process.env.CREDIT_LEDGER_MODE === "dal";
  if (ledger && !wallet) throw new Error("CREDIT_LEDGER_MODE=dal needs CREDIT_WALLET_MODE=dal.");
  ledgerStore = ledger ? dal.store(dalModule.CREDIT_LEDGER_STORE) : undefined;
  useCreditStores({
    wallet: wallet ? dal.store(dalModule.CREDIT_WALLET_STORE) : undefined,
    ledger: ledgerStore,
    runs: ledger ? dal.store(dalModule.RUN_LEASE_STORE) : undefined,
  });
  syncOnLedger = dalModule.syncCreditPurchasesOnLedger;
}

let syncOnLedger: typeof DalModule.syncCreditPurchasesOnLedger | undefined;

/** Reconciles every purchase the provider lists; true when a new one added credits. */
export function syncProviderCreditPurchases(
  prisma: PrismaClient,
  organizationId: string,
  load: () => Promise<BillingCreditPurchase[]>,
): Promise<boolean> {
  return ledgerStore && syncOnLedger
    ? syncOnLedger(ledgerStore, organizationId, load)
    : syncCreditPurchases(prisma, organizationId, load);
}

/** One payment or grant (an access grant, a referral reward) as a durable credit purchase. */
export async function reconcileCreditGrant(
  prisma: PrismaClient,
  organizationId: string,
  purchase: BillingCreditPurchase,
): Promise<void> {
  if (ledgerStore) await ledgerStore.reconcilePurchase(organizationId, purchase);
  else await reconcileCreditPurchase(prisma, organizationId, purchase);
}
