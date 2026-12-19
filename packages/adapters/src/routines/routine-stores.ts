import type { ActionApprovalRule } from "@rakazo/core";
import type { ApprovalRuleStore, RoutineRecord, RoutineStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import {
  approvalRuleOwner,
  listApprovalRules,
  Prisma,
  readRoutineOwner,
  readRoutinePrompt,
  readRoutineSchedule,
  routineActorVisibleWhere,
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

type RoutineScheduleView = Pick<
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

type RoutineRow = Prisma.RoutineGetPayload<object>;

/** A store record in the shape of the Prisma row every caller reads (same fields; JSON columns unknown). */
const asRow = (record: RoutineRecord) => record as unknown as RoutineRow;

type RoutineActor = { spaceId: string; userId: string };

/**
 * The routines of `rows` this member may see, as `routineActorVisibleWhere` decides in SQL: a
 * member's own private ones, shared-chat bots', the member's own, and group-chat ones. With
 * `activeBotOnly`, also only those whose bot is not archived. Bots and threads are not on the DAL
 * yet, so they are read from Prisma for the rows at hand.
 */
async function visibleTo(
  prisma: Pick<PrismaClient, "bot" | "thread">,
  actor: RoutineActor,
  rows: RoutineRecord[],
  activeBotOnly: boolean,
): Promise<RoutineRecord[]> {
  if (rows.length === 0) return [];
  const botIds = [...new Set(rows.map((row) => row.botId))];
  const threadIds = [...new Set(rows.flatMap((row) => (row.threadId ? [row.threadId] : [])))];
  const [bots, threads] = await Promise.all([
    prisma.bot.findMany({
      where: { id: { in: botIds }, spaceId: actor.spaceId },
      select: { id: true, conversationMode: true, archivedAt: true },
    }),
    threadIds.length > 0
      ? prisma.thread.findMany({
          where: { id: { in: threadIds } },
          select: { id: true, groupId: true },
        })
      : Promise.resolve([]),
  ]);
  const botById = new Map(bots.map((bot) => [bot.id, bot]));
  const groupOf = new Map(threads.map((thread) => [thread.id, thread.groupId]));
  return rows.filter((row) => {
    const bot = botById.get(row.botId);
    if (!bot || (activeBotOnly && bot.archivedAt !== null)) return false;
    if (row.memberUserId === actor.userId) return true;
    if (row.memberUserId !== null) return false;
    return (
      bot.conversationMode === "shared" ||
      row.userId === actor.userId ||
      (row.threadId !== null && (groupOf.get(row.threadId) ?? null) !== null)
    );
  });
}

type ActorDb = Pick<PrismaClient, "routine" | "bot" | "thread">;

/** One routine in the actor's Space that the actor may see, or null (`activeBotOnly`: and whose bot is not archived). */
export async function findActorRoutine(
  prisma: ActorDb,
  actor: RoutineActor,
  id: string,
  options: { activeBotOnly?: boolean; select?: Prisma.RoutineSelect } = {},
): Promise<RoutineRow | null> {
  const activeBotOnly = options.activeBotOnly ?? false;
  if (stores.routines) {
    const record = await stores.routines.get(actor.spaceId, id);
    if (!record) return null;
    const [visible] = await visibleTo(prisma, actor, [record], activeBotOnly);
    return visible ? asRow(visible) : null;
  }
  return prisma.routine.findFirst({
    where: {
      id,
      spaceId: actor.spaceId,
      ...(activeBotOnly ? { bot: { archivedAt: null } } : {}),
      AND: [routineActorVisibleWhere(actor.userId)],
    },
    // Callers that name columns get them; the store path always returns the whole record.
    ...(options.select ? { select: options.select } : {}),
  }) as Promise<RoutineRow | null>;
}

/** The routines of these bots that the actor may see. */
export async function listActorRoutines(
  prisma: ActorDb,
  actor: RoutineActor,
  botIds: string[],
): Promise<RoutineRow[]> {
  const routines = stores.routines;
  if (routines) {
    const lists = await Promise.all(
      botIds.map((botId) => routines.list({ spaceId: actor.spaceId, botId })),
    );
    return (await visibleTo(prisma, actor, lists.flat(), false)).map(asRow);
  }
  return prisma.routine.findMany({
    where: {
      botId: { in: botIds },
      spaceId: actor.spaceId,
      AND: [routineActorVisibleWhere(actor.userId)],
    },
  });
}

/** Creates a routine from the columns of a `routines` insert; Prisma's "SQL NULL" marker means none. */
export async function createRoutineRow(
  prisma: Pick<PrismaClient, "routine">,
  data: Prisma.RoutineUncheckedCreateInput,
): Promise<RoutineRow> {
  if (!stores.routines) return prisma.routine.create({ data });
  const { historyControls, watch, watchState, crons, eventFilters, ...rest } = data;
  const plain = (value: unknown) =>
    value === undefined || value === Prisma.DbNull || value === Prisma.JsonNull ? null : value;
  const record = await stores.routines.create({
    ...(rest as Omit<RoutineRecord, "id" | "createdAt" | "updatedAt">),
    crons: Array.isArray(crons) ? crons : (crons?.set ?? []),
    eventFilters: eventFilters ?? {},
    historyControls: plain(historyControls),
    watch: plain(watch),
    watchState: plain(watchState),
  });
  return asRow(record);
}

/** Deletes a routine of the Space; false when the store finds none (Prisma throws, as before). */
export async function deleteRoutineRow(
  prisma: Pick<PrismaClient, "routine">,
  spaceId: string,
  id: string,
): Promise<boolean> {
  if (stores.routines) return (await stores.routines.remove(spaceId, id)) !== undefined;
  // The caller has just read the routine in this Space, so a missing row is a race Prisma reports.
  await prisma.routine.delete({ where: { id } });
  return true;
}
