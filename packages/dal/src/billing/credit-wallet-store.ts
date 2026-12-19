import { defineStore } from "../types.js";

/**
 * The model-credit wallet of an organization (D7, epic #1): the projection of its funding choice
 * and balance that billing reads on every status check. Amounts are micro-dollars as plain
 * numbers (safe up to about $9 billion), so both backends hold them natively.
 *
 * Not on the store: the credit ledger itself (purchases, reservations, settlement, lots and
 * expiry) and the billing journal. They move balances inside database transactions and triggers
 * and need their own design; until then the wallet balance is written by that code, and this
 * store reads it and owns the funding fields.
 */
export type CreditFundingMode = "byok" | "credits";

export type CreditWallet = {
  readonly organizationId: string;
  /** What pays for model calls; null until the organization chose or bought credits. */
  readonly mode: CreditFundingMode | null;
  readonly balanceMicros: number;
  /** A credit checkout was opened and has not been seen to complete. */
  readonly pendingCreditCheckout: boolean;
  readonly byokFreeUntil: Date | null;
  /** When a model call first spent the organization's one-time grant. */
  readonly grantSpentAt: Date | null;
};

export interface CreditWalletStore {
  /** The wallet, created empty on first use. */
  ensure(organizationId: string): Promise<CreditWallet>;
  get(organizationId: string): Promise<CreditWallet | null>;
  /**
   * The organization's choice of funding, clearing a pending checkout. Credits only count when
   * the wallet holds a balance, otherwise the choice falls back to none.
   */
  chooseFunding(organizationId: string, funding: CreditFundingMode): Promise<CreditWallet>;
  /** Records that a credit checkout was opened. */
  markCheckoutPending(organizationId: string): Promise<void>;
  /**
   * Makes credits the funding of a wallet that holds a balance and has no funding yet, and, with
   * `afterPurchase`, of one waiting on a checkout. `firstActivation` is true when a wallet with
   * no funding became credit-funded.
   */
  activateFunded(
    organizationId: string,
    options: { afterPurchase: boolean },
  ): Promise<{ firstActivation: boolean }>;
  /**
   * Records, once, that a model call first spent the organization's grant. True for exactly the
   * caller that recorded it; the caller checks that the grant was drawn on.
   */
  claimGrantSpent(organizationId: string): Promise<boolean>;
}

export const CREDIT_WALLET_STORE = defineStore<CreditWalletStore>("CreditWalletStore");
