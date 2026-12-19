import { approvalRuleEditStore } from "@rakazo/adapters";
import type { PrismaClient } from "@rakazo/db";
import {
  ApprovalRulesChangedError,
  checkedApprovalOwner,
  prepareApprovalRule,
  removeApprovalRule,
  saveApprovalRule,
} from "@rakazo/db";

type Actor = { userId: string; spaceId: string };
type Scope = Parameters<typeof checkedApprovalOwner>[2];
type Expected = Parameters<typeof checkedApprovalOwner>[3];

/**
 * The approval-rule writes of the settings screen. With `DAL_ROUTINES_APPROVALS` on they go through
 * the ApprovalRuleStore, which takes the settings lock itself; under it the copy that applies must
 * still be the one the write was planned for. Off, they are the Prisma transaction they always were.
 */
export async function saveApprovalRuleEdit(
  prisma: PrismaClient,
  actor: Actor,
  input: Parameters<typeof prepareApprovalRule>[0],
  scope: Scope,
  expected: Expected,
) {
  const store = approvalRuleEditStore();
  if (!store) {
    return prisma.$transaction((tx) => saveApprovalRule(tx, actor, input, scope, expected));
  }
  const rule = prepareApprovalRule(input);
  const owner = await checkedApprovalOwner(prisma, actor, scope, expected);
  const { saved } = await store.applyRuleChanges(actor.spaceId, owner, [{ kind: "save", rule }], {
    verify: () => verifyOwner(prisma, actor, owner, scope, expected),
  });
  const [row] = saved;
  if (!row) throw new Error("The approval rule was not saved.");
  return row;
}

export async function removeApprovalRuleEdit(
  prisma: PrismaClient,
  actor: Actor,
  input: { id: string; scope?: Scope; expectedTarget?: Expected },
) {
  const store = approvalRuleEditStore();
  if (!store) {
    await prisma.$transaction((tx) =>
      removeApprovalRule(tx, actor, input.id, input.scope, input.expectedTarget),
    );
    return;
  }
  const owner = await checkedApprovalOwner(prisma, actor, input.scope, input.expectedTarget);
  const { removed } = await store.applyRuleChanges(
    actor.spaceId,
    owner,
    [{ kind: "remove", id: input.id }],
    { verify: () => verifyOwner(prisma, actor, owner, input.scope, input.expectedTarget) },
  );
  if (input.expectedTarget && removed === 0) throw new ApprovalRulesChangedError();
}

async function verifyOwner(
  prisma: PrismaClient,
  actor: Actor,
  owner: { kind: string },
  scope: Scope,
  expected: Expected,
) {
  const again = await checkedApprovalOwner(prisma, actor, scope, expected);
  if (again.kind !== owner.kind) throw new ApprovalRulesChangedError();
}
