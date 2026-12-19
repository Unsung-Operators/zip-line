import { MODEL_CREDITS_EXHAUSTED_ERROR } from "@rakazo/core";
import type { Db } from "@rakazo/db";
import {
  addModelCreditLot,
  beginCreditPurchaseRead,
  creditAccount,
  expireModelCredits,
  finishCreditPurchaseRead,
  modelCreditCapStatus,
  reconcileCreditPurchase,
  reserveModelCreditMicros,
  setModelCreditCap,
  settleModelCreditMicrosTx,
} from "@rakazo/db";
import type {
  CreditEntry,
  CreditEntryAttribution,
  CreditLedgerStore,
  CreditLot,
  UserCapStatus,
} from "./credit-ledger-store.js";
import { CreditsExhaustedError } from "./credit-ledger-store.js";

type EntryRow = {
  id: string;
  organizationId: string;
  source: string;
  amountMicros: bigint;
  pending: boolean;
  callId: string | null;
  userId: string | null;
  spaceId: string | null;
  runId: string | null;
  provider: string | null;
  model: string | null;
  usage: unknown;
  providerRequestId: string | null;
  reconciliationState: string | null;
  reconciliationAttempts: number;
  nextReconcileAt: Date | null;
  auditRevision: number;
  disputedMicros: bigint;
  createdAt: Date;
};

function toEntry(row: EntryRow): CreditEntry {
  const attribution: Record<string, unknown> = {};
  for (const field of ["userId", "spaceId", "runId", "provider", "model"] as const)
    if (row[field] !== null) attribution[field] = row[field];
  if (row.usage !== null) attribution.usage = row.usage;
  return {
    id: row.id,
    organizationId: row.organizationId,
    source: row.source,
    amountMicros: Number(row.amountMicros),
    pending: row.pending,
    callId: row.callId,
    attribution: attribution as CreditEntryAttribution,
    providerRequestId: row.providerRequestId,
    reconciliationState: row.reconciliationState,
    reconciliationAttempts: row.reconciliationAttempts,
    nextReconcileAt: row.nextReconcileAt,
    revision: row.auditRevision,
    disputedMicros: Number(row.disputedMicros),
    createdAt: row.createdAt,
  };
}

type LotRow = {
  id: string;
  organizationId: string;
  amountMicros: bigint;
  availableMicros: bigint;
  usedMicros: bigint;
  expiredMicros: bigint;
  expiresAt: Date | null;
  createdAt: Date;
};

const toLot = (row: LotRow): CreditLot => ({
  id: row.id,
  organizationId: row.organizationId,
  amountMicros: Number(row.amountMicros),
  availableMicros: Number(row.availableMicros),
  usedMicros: Number(row.usedMicros),
  expiredMicros: Number(row.expiredMicros),
  expiresAt: row.expiresAt,
  createdAt: row.createdAt,
});

const positive = (value: number, label: string) => {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`Invalid ${label}`);
  return BigInt(value);
};

const capStatus = (status: {
  capMicros: bigint | null;
  committedMicros: bigint;
  remainingMicros: bigint | null;
}): UserCapStatus => ({
  capMicros: status.capMicros === null ? null : Number(status.capMicros),
  committedMicros: Number(status.committedMicros),
  remainingMicros: status.remainingMicros === null ? null : Number(status.remainingMicros),
});

/**
 * Today's behaviour behind the interface: `model_credit_entries`, `model_credit_lots` and the
 * account row, moved by the code in `packages/db/src/billing` (account lock, lot allocation,
 * expiry, journal triggers). Amounts are micro-dollars, so no float conversion happens here.
 */
export function createPostgresCreditLedgerStore(prisma: Db): CreditLedgerStore {
  return {
    journalled: true,

    // The cap lives on the user row and is enforced inside `reserve`, under the user's lock.
    async setUserCap(userId, capMicros) {
      return capStatus(
        await setModelCreditCap(prisma, userId, capMicros === null ? null : BigInt(capMicros)),
      );
    },

    async userCapStatus(userId) {
      return capStatus(await modelCreditCapStatus(prisma, userId));
    },

    async reserve({ organizationId, amountMicros, callId, attribution, now }) {
      // Callers ensure the wallet first; an organization with none is just an empty one.
      await creditAccount(prisma, organizationId);
      try {
        const reservationId = await reserveModelCreditMicros(
          prisma,
          organizationId,
          positive(amountMicros, "reservation amount"),
          { ...attribution, callId } as Parameters<typeof reserveModelCreditMicros>[3],
          now,
        );
        return { reservationId };
      } catch (error) {
        if ((error as Error).message === MODEL_CREDITS_EXHAUSTED_ERROR)
          throw new CreditsExhaustedError();
        throw error;
      }
    },

    async settle(reservationId, costMicros, options = {}) {
      if (costMicros === null) return;
      if (!Number.isSafeInteger(costMicros) || costMicros < 0)
        throw new Error("Invalid model cost");
      await prisma.$transaction((tx) =>
        settleModelCreditMicrosTx(
          tx,
          reservationId,
          BigInt(costMicros),
          options.reconcile ?? false,
          options.now,
        ),
      );
    },

    async addLot({ organizationId, source, amountMicros, expiresAt, now }) {
      const lotId = await addModelCreditLot(
        prisma,
        organizationId,
        { source, amountMicros: positive(amountMicros, "credit amount"), expiresAt },
        now,
      );
      return { lotId };
    },

    async beginPurchaseRead(organizationId) {
      return { read: Number(await beginCreditPurchaseRead(prisma, organizationId)) };
    },

    async reconcilePurchase(organizationId, purchase, options = {}) {
      const granted = await reconcileCreditPurchase(
        prisma,
        organizationId,
        purchase,
        options.now,
        options.read === undefined ? undefined : BigInt(options.read),
      );
      return { grantedMicros: granted };
    },

    async finishPurchaseRead(organizationId, read) {
      await finishCreditPurchaseRead(prisma, organizationId, BigInt(read));
    },

    async expire(organizationId, now) {
      return { expiredMicros: Number(await expireModelCredits(prisma, organizationId, now)) };
    },

    async getEntry(entryId) {
      const row = await prisma.modelCreditEntry.findUnique({ where: { id: entryId } });
      return row ? toEntry(row) : null;
    },

    async getEntryByCall(callId) {
      const row = await prisma.modelCreditEntry.findUnique({ where: { callId } });
      return row ? toEntry(row) : null;
    },

    async lotOfSource(organizationId, source) {
      const entry = await prisma.modelCreditEntry.findUnique({ where: { source } });
      if (!entry || entry.organizationId !== organizationId) return null;
      const row = await prisma.modelCreditLot.findUnique({ where: { id: entry.id } });
      return row ? toLot(row) : null;
    },

    async recordReceipt(entryId, usage, providerRequestId) {
      await prisma.modelCreditEntry.updateMany({
        where: { id: entryId, pending: true },
        data: {
          usage: JSON.parse(JSON.stringify(usage)),
          ...(providerRequestId ? { providerRequestId } : {}),
        },
      });
    },

    async setProviderRequestId(entryId, providerRequestId) {
      await prisma.modelCreditEntry.updateMany({
        where: { id: entryId, providerRequestId: null },
        data: { providerRequestId },
      });
    },

    async setReconciliation(entryId, update) {
      await prisma.modelCreditEntry.updateMany({
        where: {
          id: entryId,
          ...(update.onlyIfPending ? { reconciliationState: "pending" } : {}),
        },
        data: {
          reconciliationState: update.state,
          ...(update.providerRequestId ? { providerRequestId: update.providerRequestId } : {}),
          ...(update.nextReconcileAt !== undefined
            ? { nextReconcileAt: update.nextReconcileAt }
            : {}),
        },
      });
    },

    async listOrganizationsWithDueLots(now, limit) {
      const lots = await prisma.modelCreditLot.findMany({
        where: { expiresAt: { lte: now }, availableMicros: { gt: 0n } },
        select: { organizationId: true },
        take: limit,
      });
      return [...new Set(lots.map((lot) => lot.organizationId))];
    },

    async listDueReconciliations(now, limit) {
      const rows = await prisma.modelCreditEntry.findMany({
        where: {
          reconciliationState: "pending",
          nextReconcileAt: { lte: now },
          callId: { not: null },
        },
        orderBy: [{ nextReconcileAt: "asc" }, { id: "asc" }],
        take: limit,
      });
      return rows.map(toEntry);
    },

    async claimReconciliation(entry, until) {
      const claimed = await prisma.modelCreditEntry.updateMany({
        where: { id: entry.id, auditRevision: entry.revision, reconciliationState: "pending" },
        data: { nextReconcileAt: until, reconciliationAttempts: { increment: 1 } },
      });
      return claimed.count > 0;
    },

    async listEntries(organizationId, options = {}) {
      const rows = await prisma.modelCreditEntry.findMany({
        where: {
          organizationId,
          ...(options.before ? { createdAt: { lt: options.before } } : {}),
        },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: Math.min(Math.max(options.limit ?? 50, 1), 200),
      });
      return rows.map(toEntry);
    },

    async listLots(organizationId) {
      const rows = await prisma.modelCreditLot.findMany({
        where: { organizationId },
        orderBy: [
          { expiresAt: { sort: "asc", nulls: "last" } },
          { createdAt: "asc" },
          { id: "asc" },
        ],
      });
      return rows.map(toLot);
    },
  };
}
