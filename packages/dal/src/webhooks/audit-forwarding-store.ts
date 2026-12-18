import { defineStore } from "../types.js";

/** Where the audit-log webhook forwarder stands: the last event it delivered and its retry state. */
export type AuditForwardingState = {
  /** Position of the last delivered event (`createdAt`, then `id`); null before the first delivery. */
  readonly lastCreatedAt: Date | null;
  readonly lastEventId: string | null;
  /** Failed posts in a row; each one spaces out the next attempt. */
  readonly failures: number;
  /** No post is attempted before this time; null when none is waiting. */
  readonly nextAttemptAt: Date | null;
};

/**
 * Delivery state of the audit-log webhook (D9, epic #1): one record, written only by the elected
 * reconciler, so writes are not contended. The audit events themselves are not on the DAL yet.
 */
export interface AuditForwardingStore {
  /** The current state; a forwarder that never ran reads the initial one. */
  load(): Promise<AuditForwardingState>;
  /** A post failed: keeps the cursor, stores the failure count and when to try again. */
  recordFailure(input: { failures: number; nextAttemptAt: Date }): Promise<void>;
  /** A batch was accepted: moves the cursor, clears failures and the wait. */
  recordDelivered(cursor: { createdAt: Date; id: string }): Promise<void>;
}

export const AUDIT_FORWARDING_STORE = defineStore<AuditForwardingStore>("AuditForwardingStore");
