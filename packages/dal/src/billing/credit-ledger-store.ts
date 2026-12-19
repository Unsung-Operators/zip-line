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
  readonly createdAt: Date;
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
  /** A purchase or grant. Idempotent on `source`; returns the lot id. */
  addLot(input: {
    organizationId: string;
    source: string;
    amountMicros: number;
    expiresAt: Date | null;
    now?: Date;
  }): Promise<{ lotId: string }>;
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
