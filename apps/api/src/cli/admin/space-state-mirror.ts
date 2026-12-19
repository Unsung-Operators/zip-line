import type { SpaceStateStore } from "@rakazo/dal";
import {
  createDalFromEnv,
  dalRoutinesApprovalsEnabled,
  resolveDbBackend,
  SPACE_STATE_STORE,
} from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/**
 * Keeps the DynamoDB Space item in step with a Space pause or resume (D6, #25). The reconciler
 * scan leaves paused Spaces out by reading that item, and nothing else writes it. Only with
 * `DAL_ROUTINES_APPROVALS` on and `DB_BACKEND=dynamodb`; otherwise this does nothing and the
 * command is unchanged. The write is idempotent, so pausing an already paused Space repairs it.
 */
export async function mirrorSpacePaused(
  prisma: PrismaClient,
  spaceId: string,
  paused: boolean,
  env: NodeJS.ProcessEnv = process.env,
  open: (prisma: PrismaClient, env: NodeJS.ProcessEnv) => Promise<SpaceStateStore> = defaultOpen,
): Promise<void> {
  if (!dalRoutinesApprovalsEnabled(env) || resolveDbBackend(env) !== "dynamodb") return;
  await (await open(prisma, env)).setPaused(spaceId, paused);
}

async function defaultOpen(prisma: PrismaClient, env: NodeJS.ProcessEnv) {
  return (await createDalFromEnv({ db: prisma, env })).store(SPACE_STATE_STORE);
}
