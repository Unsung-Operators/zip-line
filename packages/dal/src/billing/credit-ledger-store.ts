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
  listEntries(
    organizationId: string,
    options?: { before?: Date; limit?: number },
  ): Promise<CreditEntry[]>;
  listLots(organizationId: string): Promise<CreditLot[]>;
}

export const CREDIT_LEDGER_STORE = defineStore<CreditLedgerStore>("CreditLedgerStore");
