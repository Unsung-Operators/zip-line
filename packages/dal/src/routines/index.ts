import { dalRoutinesApprovalsEnabled } from "../config.js";
import type { BotStore } from "../identity/bot-store.js";
import { BOT_STORE } from "../identity/bot-store.js";
import { registerStore } from "../registry.js";
import { createDynamoSpaceMembershipStore } from "../spaces/space-membership-store.dynamodb.js";
import { createDynamoSpaceStateStore } from "../spaces/space-state-store.dynamodb.js";
import type { MainChatStore } from "../threads/main-chat-store.js";
import { MAIN_CHAT_STORE } from "../threads/main-chat-store.js";
import type { Dal } from "../types.js";
import { createDynamoApprovalRuleStore } from "./approval-rule-store.dynamodb.js";
import type { ApprovalRuleStore } from "./approval-rule-store.js";
import { APPROVAL_RULE_STORE } from "./approval-rule-store.js";
import { createPostgresApprovalRuleStore } from "./approval-rule-store.postgres.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";
import type { RoutineStore } from "./routine-store.js";
import { ROUTINE_STORE } from "./routine-store.js";
import { createPostgresRoutineStore } from "./routine-store.postgres.js";

export * from "./approval-rule-store.js";
export { createPostgresApprovalRuleStore } from "./approval-rule-store.postgres.js";
export * from "./routine-store.js";
export { createPostgresRoutineStore } from "./routine-store.postgres.js";

registerStore(ROUTINE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("RoutineStore on postgres needs the database client.");
    return createPostgresRoutineStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("RoutineStore on dynamodb needs the DynamoDB handle.");
    // The reconciler scan leaves paused Spaces out; the routine index cannot join to them.
    const spaces = createDynamoSpaceStateStore(dynamodb);
    const memberships = createDynamoSpaceMembershipStore(dynamodb);
    // No `runActivity`: runs are not on the DAL yet, so deleting a routine only while it has no
    // busy run, and the stranded-routine sweep, refuse to run here until a run store provides it.
    return createDynamoRoutineStore(dynamodb, {
      pausedSpaces: (ids) => spaces.pausedSpaces(ids),
      spacesOf: (userId) => memberships.spacesOf(userId),
    });
  },
});

registerStore(APPROVAL_RULE_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("ApprovalRuleStore on postgres needs the database client.");
    return createPostgresApprovalRuleStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("ApprovalRuleStore on dynamodb needs the DynamoDB handle.");
    return createDynamoApprovalRuleStore(dynamodb);
  },
});

/** The D6 stores when `DAL_ROUTINES_APPROVALS` is on; undefined means keep the Prisma path. */
export function routineStoresFor(
  dal: Dal,
  env: Record<string, string | undefined> = process.env,
):
  | {
      routines: RoutineStore;
      approvalRules: ApprovalRuleStore;
      bots: BotStore;
      mainChats: MainChatStore;
    }
  | undefined {
  if (!dalRoutinesApprovalsEnabled(env)) return undefined;
  const routines = dal.store(ROUTINE_STORE);
  if (routines.missingLoaders?.length) {
    throw new Error(
      `DAL_ROUTINES_APPROVALS is on with DB_BACKEND=${dal.backend}, but the RoutineStore has no ` +
        `${routines.missingLoaders.join(", ")} loader. Turn the flag off, or provide the loader ` +
        "(runActivity needs a run store; see docs/dal-inventory.md).",
    );
  }
  return {
    routines,
    approvalRules: dal.store(APPROVAL_RULE_STORE),
    bots: dal.store(BOT_STORE),
    mainChats: dal.store(MAIN_CHAT_STORE),
  };
}
