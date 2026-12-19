import { defineStore } from "../types.js";

/**
 * Standing approval rules (D6, epic #1): "always allow", "always ask" or "never" for a tool, site or
 * connection path. A rule belongs to an owner: an account (applies in every Space) or one member's
 * copy inside a Space. A match has one rule per owner whatever its effect or spelling.
 */
export type ApprovalRuleOwner =
  | { readonly kind: "account"; readonly userId: string }
  | { readonly kind: "space"; readonly spaceId: string; readonly userId: string };

export type ApprovalRuleInput = {
  readonly effect: string;
  readonly matchKind: string;
  readonly matchValue: string;
};

export type ApprovalRuleRecord = ApprovalRuleInput & {
  readonly id: string;
  readonly createdAt: Date;
};

/** `keepStricter` was set and the match already has a rule other than always allow. */
export class ApprovalRuleStricterError extends Error {
  override readonly name = "ApprovalRuleStricterError";
  constructor() {
    super("A stricter rule already covers this match.");
  }
}

/** One step of `applyRuleChanges`. */
export type ApprovalRuleChange =
  | {
      readonly kind: "save";
      readonly rule: ApprovalRuleInput;
      readonly keepStricter?: boolean;
    }
  | { readonly kind: "remove"; readonly id: string };

/** The rules changed since the version the caller read, or a racing writer got there first. */
export class ApprovalRulesConflictError extends Error {
  override readonly name = "ApprovalRulesConflictError";
  constructor() {
    super("Approval rules changed. Try again.");
  }
}

type ApprovalRuleChangeResult = {
  /** The rule each save left in place, in order. */
  readonly saved: ApprovalRuleRecord[];
  /** How many `remove` steps found their rule. */
  readonly removed: number;
  /** The owner's rules version after the changes. */
  readonly version: string;
};

export interface ApprovalRuleStore {
  /** A token for the owner's current rules; it changes whenever a rule is added, replaced or removed. */
  version(owner: ApprovalRuleOwner): Promise<string>;
  /**
   * Applies the steps as one unit in a Space: all of them or none. With `expectedVersion`, it
   * throws `ApprovalRulesConflictError` unless the owner's rules are still at that version, and of
   * two writers racing from one version exactly one wins. Postgres takes the Space settings lock
   * (the member's row, the lock every settings change takes) and the per-match locks inside one
   * transaction; `verify` runs under the settings lock, before anything is written, and what it
   * throws leaves the rules unchanged (the caller checks there that the owner is still the copy
   * that applies). DynamoDB writes the steps and a version item in one TransactWriteItems
   * conditioned on the versions it read; it has no settings lock, so `verify` runs just before.
   */
  applyRuleChanges(
    spaceId: string,
    owner: ApprovalRuleOwner,
    changes: readonly ApprovalRuleChange[],
    options?: { readonly expectedVersion?: string; readonly verify?: () => Promise<void> },
  ): Promise<ApprovalRuleChangeResult>;
  /** The owner's rules, oldest first. */
  list(owner: ApprovalRuleOwner): Promise<ApprovalRuleRecord[]>;
  /**
   * Saves the rule and drops every other rule of the same match (same kind, same target as
   * `approvalRuleTargetKey` reads it, whatever the effect). Saving what is already stored keeps the
   * stored rule, its id and its date. With `keepStricter`, throws `ApprovalRuleStricterError`
   * instead of replacing a rule whose effect is not always allow.
   */
  save(
    owner: ApprovalRuleOwner,
    input: ApprovalRuleInput,
    options?: { readonly keepStricter?: boolean },
  ): Promise<ApprovalRuleRecord>;
  /** Removes one rule of the owner; false when the owner has no rule with that id. */
  remove(owner: ApprovalRuleOwner, id: string): Promise<boolean>;
  /** Removes every rule of the owner (member removed, account deleted) and returns how many. */
  removeAll(owner: ApprovalRuleOwner): Promise<number>;
}

export const APPROVAL_RULE_STORE = defineStore<ApprovalRuleStore>("ApprovalRuleStore");
