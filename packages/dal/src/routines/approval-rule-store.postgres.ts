import { approvalRuleTargetKey } from "@rakazo/core";
import type { Db, Prisma } from "@rakazo/db";
import { runAsSystem, withTransactionRetry } from "@rakazo/db";
import type { ApprovalRuleOwner, ApprovalRuleStore } from "./approval-rule-store.js";
import { ApprovalRuleStricterError } from "./approval-rule-store.js";

const select = {
  id: true,
  effect: true,
  matchKind: true,
  matchValue: true,
  createdAt: true,
} as const;

/** Same lock key as before the store existed, so a release still running the old code excludes this one. */
function lockRule(
  tx: Prisma.TransactionClient,
  owner: ApprovalRuleOwner,
  rule: { matchKind: string; matchValue: string },
) {
  const who =
    owner.kind === "account" ? `account:${owner.userId}` : `${owner.spaceId}:${owner.userId}`;
  const value = approvalRuleTargetKey(rule.matchKind, rule.matchValue);
  return tx.$queryRaw`
    SELECT pg_advisory_xact_lock(hashtextextended(${`approval-rule:${who}:${rule.matchKind}:${value}`}, 0))::text AS "lock"
  `;
}

type Client = Pick<Db, "$transaction" | "actionApprovalRule" | "userActionApprovalRule">;

/** Today's behaviour behind the interface: `user_action_approval_rules` and `action_approval_rules`. */
export function createPostgresApprovalRuleStore(prisma: Client): ApprovalRuleStore {
  const orderBy = [{ createdAt: "asc" }, { id: "asc" }] as const;
  const where = (owner: ApprovalRuleOwner) =>
    owner.kind === "account"
      ? { userId: owner.userId }
      : { spaceId: owner.spaceId, createdByUserId: owner.userId };
  const table = (
    client: Pick<Prisma.TransactionClient, "actionApprovalRule" | "userActionApprovalRule">,
    owner: ApprovalRuleOwner,
  ) => (owner.kind === "account" ? client.userActionApprovalRule : client.actionApprovalRule);

  return {
    list(owner) {
      return runAsSystem("list approval rules", () =>
        // Both delegates share the selected shape; the owner filter differs.
        (table(prisma, owner) as typeof prisma.userActionApprovalRule).findMany({
          where: where(owner),
          select,
          orderBy: [...orderBy],
        }),
      );
    },

    save(owner, input, options) {
      return runAsSystem("save an approval rule", () =>
        withTransactionRetry(() =>
          prisma.$transaction(async (tx) => {
            await lockRule(tx, owner, input);
            const target = approvalRuleTargetKey(input.matchKind, input.matchValue);
            const delegate = table(tx, owner) as typeof tx.userActionApprovalRule;
            const rows = await delegate.findMany({
              where: { ...where(owner), matchKind: input.matchKind },
              select,
              orderBy: [...orderBy],
            });
            const matching = rows.filter(
              (row) => approvalRuleTargetKey(input.matchKind, row.matchValue) === target,
            );
            if (options?.keepStricter && matching.some((row) => row.effect !== "always_allow")) {
              throw new ApprovalRuleStricterError();
            }
            const same = matching.find(
              (row) => row.effect === input.effect && row.matchValue === input.matchValue,
            );
            const replaced = matching.filter((row) => row !== same).map((row) => row.id);
            if (replaced.length) await delegate.deleteMany({ where: { id: { in: replaced } } });
            if (same) return same;
            const data = {
              effect: input.effect,
              matchKind: input.matchKind,
              matchValue: input.matchValue,
            };
            return owner.kind === "account"
              ? tx.userActionApprovalRule.create({
                  data: { userId: owner.userId, ...data },
                  select,
                })
              : tx.actionApprovalRule.create({
                  data: { spaceId: owner.spaceId, createdByUserId: owner.userId, ...data },
                  select,
                });
          }),
        ),
      );
    },

    async remove(owner, id) {
      const { count } = await runAsSystem("remove an approval rule", () =>
        (table(prisma, owner) as typeof prisma.userActionApprovalRule).deleteMany({
          where: { id, ...where(owner) },
        }),
      );
      return count > 0;
    },

    async removeAll(owner) {
      const { count } = await runAsSystem("remove an owner's approval rules", () =>
        (table(prisma, owner) as typeof prisma.userActionApprovalRule).deleteMany({
          where: where(owner),
        }),
      );
      return count;
    },
  };
}
