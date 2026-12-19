import type { AgentRuntimeEvent, UsageOperationKind } from "@rakazo/adapter-kit";
import { withTransactionRetry } from "../database/transaction-retry.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";
import {
  hasFinalModelCost,
  MICROS_PER_DOLLAR,
  RECONCILED_ESTIMATE_COST_SOURCE,
  settleModelCreditsTx,
} from "./model-credits.js";

/**
 * The credit ledger of a deployment that runs it on the DAL (`CREDIT_LEDGER_MODE=dal`): what usage
 * settlement needs from `CreditLedgerStore`, which satisfies it structurally.
 */
interface UsageCreditLedger {
  getEntryByCall(callId: string): Promise<{
    id: string;
    pending: boolean;
    reconciliationState: string | null;
    attribution: { userId?: string; spaceId?: string; provider?: string; model?: string };
  } | null>;
  settle(
    reservationId: string,
    costMicros: number | null,
    options?: { reconcile?: boolean },
  ): Promise<void>;
  setReconciliation(
    entryId: string,
    update: {
      state: "pending" | "complete";
      nextReconcileAt?: Date | null;
      providerRequestId?: string | null;
    },
  ): Promise<void>;
}

let creditLedger: UsageCreditLedger | undefined;

/** Routes settlement of credit-funded calls to the DAL ledger; undefined restores Prisma. */
export function useUsageCreditLedger(ledger: UsageCreditLedger | undefined) {
  creditLedger = ledger;
}

type UsageEvent = Extract<AgentRuntimeEvent, { type: "usage" }>;
export interface UsageAttribution {
  fundingSource?: "customer" | "operator";
  spaceId: string;
  userId: string;
  botId?: string;
  runId?: string;
  parentRunId?: string;
  operationId?: string;
  operationKind?: UsageOperationKind;
}

/** Usage is financial history, independent from message clearing or bot deletion. */
export async function recordUsage(
  prisma: Pick<PrismaClient, "$transaction">,
  event: UsageEvent,
  attribution: UsageAttribution,
  reconcile = false,
) {
  const observation = {
    providerRequestId: event.providerRequestId ?? null,
    inputTokens: event.inputTokens,
    outputTokens: event.outputTokens,
    cacheReadTokens: event.cacheReadTokens ?? null,
    cacheWriteTokens: event.cacheWriteTokens ?? null,
    cacheWrite1hTokens: event.cacheWrite1hTokens ?? null,
    reasoningTokens: event.reasoningTokens ?? null,
    totalTokens: event.totalTokens ?? null,
    costUsd: event.costUsd ?? null,
    costSource: event.costSource ?? null,
    pricingVersion: event.pricingVersion ?? null,
    pricingSnapshot: event.pricingSnapshot
      ? JSON.parse(JSON.stringify(event.pricingSnapshot))
      : undefined,
    usageSource: event.usageSource ?? null,
    ...(event.billing ? { billing: event.billing } : {}),
  };
  const data = {
    fundingSource: attribution.fundingSource ?? "customer",
    provider: event.provider,
    model: event.model,
    spaceId: attribution.spaceId,
    userId: attribution.userId,
    botId: attribution.botId,
    runId: attribution.runId,
    operationId: attribution.operationId,
    parentRunId: attribution.parentRunId ?? attribution.runId,
    ...observation,
    callId: event.callId ?? null,
    operationKind: attribution.operationKind ?? event.operationKind ?? "answer",
    agentId: event.agentId ?? null,
  };
  const settleLater = await withTransactionRetry(() =>
    prisma.$transaction(async (tx) => {
      await tx.usageRecord.createMany({ data: [data], skipDuplicates: true });
      if (attribution.fundingSource === "operator") {
        if (reconcile && event.callId)
          await tx.usageRecord.updateMany({
            where: {
              callId: event.callId,
              fundingSource: "operator",
              userId: attribution.userId,
              spaceId: attribution.spaceId,
            },
            data: observation,
          });
        return;
      }
      const ledger = creditLedger;
      const entry = event.callId ? await creditEntry(tx, ledger, event.callId) : null;
      if (!entry) return;
      if (
        entry.userId !== attribution.userId ||
        entry.spaceId !== attribution.spaceId ||
        entry.provider !== event.provider ||
        entry.model !== event.model
      )
        throw new Error("Usage attribution does not match its credit reservation");
      let usage = await tx.usageRecord.findUniqueOrThrow({ where: { callId: event.callId! } });
      // A call that outlived the reconciler's patience replaces its fallback with real usage.
      const correctsEstimate =
        !reconcile &&
        usage.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
        event.costUsd != null &&
        event.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
      // Real usage recorded before the reconciler's fallback beats it: a final cost stands, and a
      // measured estimate is finalized as recorded rather than replaced.
      const keepsRecordedCost =
        reconcile &&
        event.costSource === RECONCILED_ESTIMATE_COST_SOURCE &&
        usage.costUsd != null &&
        usage.costSource !== RECONCILED_ESTIMATE_COST_SOURCE;
      if (
        (keepsRecordedCost && hasFinalModelCost(usage)) ||
        (!entry.pending &&
          entry.reconciliationState === "complete" &&
          !reconcile &&
          !correctsEstimate)
      )
        return;
      if (keepsRecordedCost) {
        usage = await tx.usageRecord.update({
          where: { id: usage.id },
          data: { costSource: RECONCILED_ESTIMATE_COST_SOURCE },
        });
      } else if (reconcile || correctsEstimate) {
        usage = await tx.usageRecord.update({
          where: { id: usage.id },
          data: observation,
        });
      }
      const complete = correctsEstimate || hasFinalModelCost(usage);
      if (ledger) {
        // The ledger is not in this transaction (it may not be in this database): it settles once
        // the usage is stored, and a failure leaves the entry pending for the reconciler to redo.
        const costUsd = usage.costUsd;
        const providerRequestId = usage.providerRequestId;
        const reconcileEntry = reconcile || correctsEstimate;
        return async () => {
          if (costUsd !== null) {
            if (!Number.isFinite(costUsd) || costUsd < 0) throw new Error("Invalid model cost");
            await ledger.settle(entry.id, Math.ceil(costUsd * MICROS_PER_DOLLAR), {
              reconcile: reconcileEntry,
            });
          }
          await ledger.setReconciliation(entry.id, {
            state: complete ? "complete" : "pending",
            ...(providerRequestId ? { providerRequestId } : {}),
            ...(complete ? { nextReconcileAt: null } : {}),
          });
        };
      }
      await settleModelCreditsTx(tx, entry.id, usage.costUsd, reconcile || correctsEstimate);
      await tx.modelCreditEntry.update({
        where: { id: entry.id },
        data: {
          reconciliationState: complete ? "complete" : "pending",
          ...(usage.providerRequestId ? { providerRequestId: usage.providerRequestId } : {}),
          ...(complete ? { nextReconcileAt: null } : {}),
        },
      });
    }),
  );
  await settleLater?.();
}

type CreditEntryScope = {
  id: string;
  pending: boolean;
  reconciliationState: string | null;
  userId?: string | null;
  spaceId?: string | null;
  provider?: string | null;
  model?: string | null;
};

/** The credit reservation of a call, from the DAL ledger when it holds them, else from Prisma. */
async function creditEntry(
  tx: Prisma.TransactionClient,
  ledger: UsageCreditLedger | undefined,
  callId: string,
): Promise<CreditEntryScope | null> {
  if (!ledger) return tx.modelCreditEntry.findUnique({ where: { callId } });
  const entry = await ledger.getEntryByCall(callId);
  return entry
    ? {
        id: entry.id,
        pending: entry.pending,
        reconciliationState: entry.reconciliationState,
        ...entry.attribution,
      }
    : null;
}
