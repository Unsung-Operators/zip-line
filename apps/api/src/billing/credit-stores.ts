import { useCreditStores } from "@rakazo/adapters";
import type * as DalModule from "@rakazo/dal";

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
  useCreditStores({
    wallet: wallet ? dal.store(dalModule.CREDIT_WALLET_STORE) : undefined,
    ledger: ledger ? dal.store(dalModule.CREDIT_LEDGER_STORE) : undefined,
  });
}
