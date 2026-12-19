import { defineStore } from "../types.js";

/**
 * The model-credit ledger of an organization (D7, epic #1, #26 part 3): reservations, settlement,
 * lots and expiry. Amounts are micro-dollars as plain numbers, like the wallet. Design and the
 * DynamoDB key layout are in `docs/dal-credit-ledger.md`. The wallet balance moves with every
 * call here, in the same transaction, so it always equals the sum of the open lots.
 */
export type CreditEntryAttribution = {
  readonly userId?: string;
  readonly spaceId?: string;
  readonly runId?: string;
  readonly provider?: string;
  readonly model?: string;
  readonly usage?: unknown;
};

export type CreditEntry = {
  readonly id: string;
  readonly organizationId: string;
  readonly source: string;
  /** Negative for spend (a reservation or settled call), positive for a purchase or grant. */
  readonly amountMicros: number;
  readonly pending: boolean;
  readonly callId: string | null;
  readonly attribution: CreditEntryAttribution;
  /** The provider's id of the call, once a receipt or the stream reported it. */
  readonly providerRequestId: string | null;
  /** The reconciler's bookkeeping of a call: `pending` until a final cost is known, then `complete` (or `needs_review`). */
  readonly reconciliationState: string | null;
  /** How many times the reconciler claimed the call. */
  readonly reconciliationAttempts: number;
  /** When the reconciler looks at a pending call next; null once it is complete or in review. */
  readonly nextReconcileAt: Date | null;
  /** Changes with every write to the entry; `claimReconciliation` is conditional on it. */
  readonly revision: number;
  /** Micros of a purchase an open payment dispute holds back (0 for anything else). */
  readonly disputedMicros: number;
  readonly createdAt: Date;
};

/**
 * A payment as the billing provider lists it (the shape of `BillingCreditPurchase`). Cents become
 * micro-dollars at 10,000 per cent.
 */
type CreditPurchase = {
  /** Stable provider payment identity, kept through refunds and disputes. */
  readonly id: string;
  /** Paid net of refunds and lost disputes; a reduction is final. */
  readonly amountCents: number;
  /** Part of `amountCents` an open dispute holds back; it returns if the dispute is won. */
  readonly disputedCents?: number;
  /** Service-period end (ISO); absent for credits that never expire. */
  readonly expiresAt?: string;
};

export type CreditLot = {
  readonly id: string;
  readonly organizationId: string;
  readonly amountMicros: number;
  readonly availableMicros: number;
  readonly usedMicros: number;
  readonly expiredMicros: number;
  /** Null for credits that never expire. */
  readonly expiresAt: Date | null;
  readonly createdAt: Date;
};

export class CreditsExhaustedError extends Error {
  constructor() {
    super("Model credits are exhausted.");
    this.name = "CreditsExhaustedError";
  }
}

/** A reservation needs more lots than one transaction holds; expire and compact lots first. */
export class CreditLedgerFragmentedError extends Error {
  constructor(organizationId: string) {
    super(`Credit lots of ${organizationId} are too fragmented to reserve in one step.`);
    this.name = "CreditLedgerFragmentedError";
  }
}

/** A user's operator-set cap on hosted model credits, in micro-dollars (null: no cap). */
export type UserCapStatus = {
  capMicros: number | null;
  /** What the user's attributed calls cost, holds included. */
  committedMicros: number;
  /** Null without a cap, else never below 0. */
  remainingMicros: number | null;
};

export interface CreditLedgerStore {
  /** Holds `amountMicros` from the lots that expire first. The same `callId` returns the same id. */
  reserve(input: {
    organizationId: string;
    amountMicros: number;
    callId: string;
    attribution?: CreditEntryAttribution;
    now?: Date;
  }): Promise<{ reservationId: string }>;
  /**
   * Sets the final cost of a reservation, returning or taking the difference. A null cost keeps
   * the hold. Settling a settled reservation changes nothing unless `reconcile` is set.
   */
  settle(
    reservationId: string,
    costMicros: number | null,
    options?: { reconcile?: boolean; now?: Date },
  ): Promise<void>;
  /**
   * Sets (or, with null, removes) the cap on what one user's calls may commit across every
   * organization; the reserve of a capped user fails with `MODEL_CREDIT_CAP_REACHED_ERROR` once
   * it would pass the cap. Operator control; returns the new status.
   */
  setUserCap(userId: string, capMicros: number | null): Promise<UserCapStatus>;
  userCapStatus(userId: string): Promise<UserCapStatus>;
  /** A purchase or grant. Idempotent on `source`; returns the lot id. */
  addLot(input: {
    organizationId: string;
    source: string;
    amountMicros: number;
    expiresAt: Date | null;
    now?: Date;
  }): Promise<{ lotId: string }>;
  /**
   * Numbers a provider read of an organization's purchases. Take it before the read starts, so a
   * later read always carries a larger number.
   */
  beginPurchaseRead(organizationId: string): Promise<{ read: number }>;
  /**
   * Reconciles one provider payment with its one durable grant: replay changes nothing, a refund
   * or lost dispute lowers it for good, and credits an open dispute holds come back when it is
   * won (a hold the grant had already spent is charged to other lots and returned with it).
   * `read` is the number from `beginPurchaseRead`: a read older than the one that last changed
   * this purchase, or than a read that finished, is skipped, so it cannot undo a newer one.
   * `grantedMicros` is what a purchase seen for the first time granted, else 0.
   */
  reconcilePurchase(
    organizationId: string,
    purchase: CreditPurchase,
    options?: { read?: number; now?: Date },
  ): Promise<{ grantedMicros: number }>;
  /** Retires the reads before `read`; call it only after every payment of that read applied. */
  finishPurchaseRead(organizationId: string, read: number): Promise<void>;
  /** Moves the remaining balance of every due lot to expired; returns the amount expired. */
  expire(organizationId: string, now?: Date): Promise<{ expiredMicros: number }>;
  getEntry(entryId: string): Promise<CreditEntry | null>;
  /** The reservation of a call, whichever organization holds it. */
  getEntryByCall(callId: string): Promise<CreditEntry | null>;
  /** The lot a purchase or grant `source` created, or null. */
  lotOfSource(organizationId: string, source: string): Promise<CreditLot | null>;
  /**
   * Keeps what the provider reported on a reservation that is still pending (a settled one keeps
   * its record), with the provider's request id when it has one.
   */
  recordReceipt(entryId: string, usage: unknown, providerRequestId?: string | null): Promise<void>;
  /** Sets the provider's request id of a reservation that has none yet. */
  setProviderRequestId(entryId: string, providerRequestId: string): Promise<void>;
  /** The reconciler's bookkeeping; an omitted `nextReconcileAt` stays, null clears it. */
  setReconciliation(
    entryId: string,
    update: {
      state: "pending" | "complete" | "needs_review";
      nextReconcileAt?: Date | null;
      providerRequestId?: string | null;
      /** Changes nothing unless the call is still pending (the reconciler's final write). */
      onlyIfPending?: boolean;
    },
  ): Promise<void>;
  /** Organizations that have a lot past its expiry with value left, at most `limit`. */
  listOrganizationsWithDueLots(now: Date, limit: number): Promise<string[]>;
  /**
   * Calls whose reconciliation is pending and due at `now`, earliest first, at most `limit`. A
   * stale read is possible; `claimReconciliation` is what makes one reconciler own a call.
   */
  listDueReconciliations(now: Date, limit: number): Promise<CreditEntry[]>;
  /**
   * Takes a due call for the reconciler: counts an attempt and moves its next look to `until`.
   * False when the entry changed since it was read (`revision`) or is no longer pending.
   */
  claimReconciliation(entry: { id: string; revision: number }, until: Date): Promise<boolean>;
  /**
   * Whether every balance change is also journalled in `billing_audit_events` (Postgres, by
   * triggers), so the reconciler can check the wallet against it. DynamoDB has no journal yet.
   */
  readonly journalled: boolean;
  listEntries(
    organizationId: string,
    options?: { before?: Date; limit?: number },
  ): Promise<CreditEntry[]>;
  listLots(organizationId: string): Promise<CreditLot[]>;
}

export const CREDIT_LEDGER_STORE = defineStore<CreditLedgerStore>("CreditLedgerStore");

/**
 * Reconciles every purchase the provider lists on the ledger; true when a new one added credits.
 * The shared flow of both backends: number the read, apply each payment, retire the read.
 */
export async function syncCreditPurchasesOnLedger(
  ledger: Pick<CreditLedgerStore, "beginPurchaseRead" | "reconcilePurchase" | "finishPurchaseRead">,
  organizationId: string,
  load: () => Promise<CreditPurchase[]>,
): Promise<boolean> {
  const { read } = await ledger.beginPurchaseRead(organizationId);
  let added = false;
  for (const purchase of await load()) {
    const { grantedMicros } = await ledger.reconcilePurchase(organizationId, purchase, { read });
    if (grantedMicros > 0) added = true;
  }
  await ledger.finishPurchaseRead(organizationId, read);
  return added;
}
