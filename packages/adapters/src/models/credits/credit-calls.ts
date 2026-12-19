import { randomUUID } from "node:crypto";
import type { AgentUsage } from "@rakazo/adapter-kit";
import { MODEL_CREDITS_EXHAUSTED_ERROR } from "@rakazo/core";
import type { CreditLedgerStore, CreditWalletStore, RunLeaseStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import {
  claimFirstGrantSpend,
  creditAccount,
  modelCreditGrantId,
  recordModelCreditReceipt,
  reservationMicros,
  reserveModelCredits,
  setModelCreditProviderRequestId,
  useUsageCreditLedger,
} from "@rakazo/db";

/**
 * The credit stores of a deployment that runs model credits on the DAL (`CREDIT_WALLET_MODE=dal`
 * and `CREDIT_LEDGER_MODE=dal`). Unset, every function below runs today's Prisma code unchanged.
 */
export type CreditStores = {
  wallet?: CreditWalletStore;
  ledger?: CreditLedgerStore;
  /** Reads a call's run for the reconciler; set with the ledger. */
  runs?: RunLeaseStore;
};

let stores: CreditStores = {};

/**
 * Set once at startup by the API: the wallet store when `CREDIT_WALLET_MODE=dal`, the ledger store
 * when `CREDIT_LEDGER_MODE=dal`. A missing store keeps Prisma; usage settlement follows the ledger.
 */
export function useCreditStores(next: CreditStores | undefined) {
  stores = next ?? {};
  useUsageCreditLedger(stores.ledger);
}

/** The ledger store of this deployment when `CREDIT_LEDGER_MODE=dal`, for the reconciler. */
export const creditLedgerStore = () => stores.ledger;

/** The run store of this deployment when `CREDIT_LEDGER_MODE=dal`, for the reconciler. */
export const creditRunStore = () => stores.runs;

type CreditAttribution = {
  callId?: string;
  userId?: string;
  spaceId?: string;
  runId?: string;
  provider?: string;
  model?: string;
  usage?: AgentUsage;
};

/** What the observer needs of an organization's wallet; balance in micro-dollars. */
export async function creditWalletOf(prisma: PrismaClient, organizationId: string) {
  if (stores.wallet) {
    const wallet = await stores.wallet.ensure(organizationId);
    return {
      mode: wallet.mode,
      balanceMicros: wallet.balanceMicros,
      grantSpentAt: wallet.grantSpentAt,
    };
  }
  const account = await creditAccount(prisma, organizationId);
  return {
    mode: account.mode,
    balanceMicros: Number(account.balanceMicros),
    grantSpentAt: account.grantSpentAt,
  };
}

/** Holds the most a call may cost; the reservation id. Throws the exhausted error when short. */
export async function reserveCredit(
  prisma: PrismaClient,
  organizationId: string,
  maxCostUsd: number,
  attribution: CreditAttribution,
): Promise<string> {
  const { ledger } = stores;
  if (!ledger) return reserveModelCredits(prisma, organizationId, maxCostUsd, attribution);
  const micros = Number(reservationMicros(maxCostUsd));
  const { callId, ...attributed } = attribution;
  try {
    const { reservationId } = await ledger.reserve({
      organizationId,
      amountMicros: micros,
      callId: callId ?? randomUUID(),
      attribution: attributed,
    });
    return reservationId;
  } catch (error) {
    // By name: this file must not load the DAL (and its Prisma helpers) when the flags are off.
    if ((error as Error).name === "CreditsExhaustedError")
      throw new Error(MODEL_CREDITS_EXHAUSTED_ERROR);
    throw error;
  }
}

/** Keeps what the provider reported; a proven pre-generation stop settles at zero at once. */
export async function recordCreditReceipt(
  prisma: PrismaClient,
  reservationId: string,
  usage: AgentUsage | null,
) {
  const { ledger } = stores;
  if (!ledger) return recordModelCreditReceipt(prisma, reservationId, usage);
  if (!usage) return;
  await ledger.recordReceipt(reservationId, usage, usage.providerRequestId);
  if (
    usage.costUsd === 0 &&
    (usage.usageSource === "not-started" || usage.usageSource === "provider-rejected")
  ) {
    await ledger.settle(reservationId, 0);
    const entry = await ledger.getEntry(reservationId);
    if (entry?.reconciliationState === "pending")
      await ledger.setReconciliation(reservationId, {
        state: "pending",
        nextReconcileAt: new Date(),
      });
  }
}

export async function setCreditProviderRequestId(
  prisma: PrismaClient,
  reservationId: string,
  providerRequestId: string,
) {
  if (stores.ledger) return stores.ledger.setProviderRequestId(reservationId, providerRequestId);
  await setModelCreditProviderRequestId(prisma, reservationId, providerRequestId);
}

/** True for exactly one caller, once a call has drawn on the organization's grant. */
export async function claimGrantSpend(prisma: PrismaClient, organizationId: string) {
  const { ledger, wallet } = stores;
  if (!ledger || !wallet) return claimFirstGrantSpend(prisma, organizationId);
  const lot = await ledger.lotOfSource(organizationId, modelCreditGrantId(organizationId));
  if (!lot || lot.usedMicros <= 0) return false;
  return wallet.claimGrantSpent(organizationId);
}
