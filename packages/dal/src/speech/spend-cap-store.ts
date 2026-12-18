import { defineStore } from "../types.js";

/** What `charge` decided: the charge was added, or it would have put the org over its cap. */
export type SpendCapCharge =
  | { readonly allowed: true; readonly spentMicros: number }
  | { readonly allowed: false };

/**
 * Operator-funded speech spend against a cap (D9, epic #1): one running total per organization
 * and billing period, in micros. The cap check and the increment are one atomic step, so
 * concurrent charges can never overspend; a rejection means the organization is over its cap.
 * Amounts are whole, non-negative, safe integers.
 */
export interface SpendCapStore {
  /**
   * Adds `costMicros` to the period's total only when the total stays within `capMicros`
   * (`spent + cost <= cap`). A rejected charge changes nothing. The first charge of a period
   * creates its total.
   */
  charge(input: {
    organizationId: string;
    /** The billing period the total belongs to, for example "2026-12". */
    period: string;
    costMicros: number;
    capMicros: number;
  }): Promise<SpendCapCharge>;
  /** The period's total so far; 0 when nothing was charged. */
  spent(organizationId: string, period: string): Promise<number>;
}

export const SPEND_CAP_STORE = defineStore<SpendCapStore>("SpendCapStore");

/** Rejects amounts the backends cannot store exactly. */
export function assertMicros(value: number, label: string): void {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`${label} must be a non-negative whole number of micros`);
  }
}

export function assertSpendKey(organizationId: string, period: string): void {
  if (!organizationId) throw new RangeError("organizationId must not be empty");
  if (!period) throw new RangeError("period must not be empty");
}
