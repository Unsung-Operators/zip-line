import type { CreditLedgerStore, CreditWalletStore } from "@rakazo/dal";
import { CREDIT_LEDGER_STORE, CREDIT_WALLET_STORE, createDalFromEnv } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/**
 * The credit stores of DB_BACKEND for an operator command, or undefined when the credit flags
 * are not both `dal` (the command then keeps using Prisma). Same rule as the server: the ledger
 * needs the wallet on the DAL too.
 */
export async function creditStoresForCli(
  prisma: PrismaClient,
  environment: NodeJS.ProcessEnv = process.env,
): Promise<{ ledger: CreditLedgerStore; wallet: CreditWalletStore } | undefined> {
  const ledger = environment.CREDIT_LEDGER_MODE === "dal";
  const wallet = environment.CREDIT_WALLET_MODE === "dal";
  if (ledger && !wallet) throw new Error("CREDIT_LEDGER_MODE=dal needs CREDIT_WALLET_MODE=dal.");
  if (!ledger) return undefined;
  const dal = await createDalFromEnv({ db: prisma });
  return { ledger: dal.store(CREDIT_LEDGER_STORE), wallet: dal.store(CREDIT_WALLET_STORE) };
}
