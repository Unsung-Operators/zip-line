import type { ActionApprovalRule } from "@rakazo/core";
import type { ApprovalRuleStore, RoutineRecord, RoutineStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import {
  approvalRuleOwner,
  listApprovalRules,
  readRoutineOwner,
  readRoutinePrompt,
  readRoutineSchedule,
} from "@rakazo/db";

/**
 * The routine and approval-rule stores of a deployment that sets `DAL_ROUTINES_APPROVALS`. Unset,
 * every read below runs today's Prisma query unchanged.
 */
export type RoutineStores = { routines?: RoutineStore; approvalRules?: ApprovalRuleStore };

let stores: RoutineStores = {};

/** Set once at startup by the API; undefined keeps Prisma. */
export function useRoutineStores(next: RoutineStores | undefined) {
  stores = next ?? {};
}

type Reader = Pick<PrismaClient, "routine">;

/** The routine's author, or null when it is gone. */
export async function routineOwnerId(
  prisma: Reader,
  routine: { id: string; spaceId?: string },
): Promise<string | null> {
  if (stores.routines && routine.spaceId)
    return (await stores.routines.get(routine.spaceId, routine.id))?.userId ?? null;
  return (await readRoutineOwner(prisma, routine.id))?.userId ?? null;
}

export type RoutineScheduleView = Pick<
  RoutineRecord,
  "name" | "timezone" | "watch" | "endsAt" | "active" | "nextRunAt"
> & { crons: string[] };

/** What a routine's run is told about its schedule, or null when the routine is gone. */
export async function routineScheduleView(
  prisma: Reader,
  routine: { id: string; spaceId: string },
): Promise<RoutineScheduleView | null> {
  if (stores.routines) {
    const row = await stores.routines.get(routine.spaceId, routine.id);
    return row
      ? {
          name: row.name,
          timezone: row.timezone,
          crons: [...row.crons],
          watch: row.watch,
          endsAt: row.endsAt,
          active: row.active,
          nextRunAt: row.nextRunAt,
        }
      : null;
  }
  return readRoutineSchedule(prisma, routine.id);
}

/** The prompt of a routine of this bot in this Space (in the group thread when one is given). */
export async function routinePromptOf(
  prisma: Reader,
  target: { id: string; spaceId: string; botId: string; threadId?: string | null },
): Promise<{ prompt: string } | null> {
  if (stores.routines) {
    const row = await stores.routines.get(target.spaceId, target.id);
    if (!row || row.botId !== target.botId) return null;
    if (target.threadId && row.threadId !== target.threadId) return null;
    return { prompt: row.prompt };
  }
  return readRoutinePrompt(prisma, target);
}

/**
 * The approval rules that apply to a member in a Space, oldest first: from the ApprovalRuleStore
 * when it is set, else the Postgres tables.
 */
export async function approvalRulesOf(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
) {
  // The records carry a Date where the contract's rule names a string, as Prisma's rows always did.
  const rules = stores.approvalRules
    ? await stores.approvalRules.list(await approvalRuleOwner(prisma, scope))
    : await listApprovalRules(prisma, scope);
  return rules as unknown as ActionApprovalRule[];
}
