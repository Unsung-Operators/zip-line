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

export interface ApprovalRuleStore {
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
