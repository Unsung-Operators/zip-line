import { routineActorVisibleWhere } from "../bots/member-threads.js";
import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

/**
 * The Postgres queries behind the routines API's actor-scoped reads and its create and delete, for
 * callers that move onto the RoutineStore (`DAL_ROUTINES_APPROVALS`). With the flag off they are
 * the queries those callers ran before, unchanged; with it on, `routineIdsVisibleTo` supplies what
 * the store cannot: the bot and thread facts `routineActorVisibleWhere` joins on.
 */
type Actor = { spaceId: string; userId: string };

export function findActorRoutineRow(
  prisma: Pick<PrismaClient, "routine">,
  actor: Actor,
  id: string,
  options: { activeBotOnly?: boolean; select?: Prisma.RoutineSelect } = {},
) {
  return prisma.routine.findFirst({
    where: {
      id,
      spaceId: actor.spaceId,
      ...(options.activeBotOnly ? { bot: { archivedAt: null } } : {}),
      AND: [routineActorVisibleWhere(actor.userId)],
    },
    ...(options.select ? { select: options.select } : {}),
  });
}

export function listActorRoutineRows(
  prisma: Pick<PrismaClient, "routine">,
  actor: Actor,
  botIds: string[],
) {
  return prisma.routine.findMany({
    where: {
      botId: { in: botIds },
      spaceId: actor.spaceId,
      AND: [routineActorVisibleWhere(actor.userId)],
    },
  });
}

export function createRoutineData(
  prisma: Pick<PrismaClient, "routine">,
  data: Prisma.RoutineUncheckedCreateInput,
) {
  return prisma.routine.create({ data });
}

export function deleteRoutineById(prisma: Pick<PrismaClient, "routine">, id: string) {
  return prisma.routine.delete({ where: { id } });
}

type Row = {
  botId: string;
  threadId: string | null;
  userId: string;
  memberUserId: string | null;
};

/**
 * The rows this member may see, as `routineActorVisibleWhere` decides in SQL: their own private
 * ones, shared-chat bots', their own, and group-chat ones. With `activeBotOnly`, only those whose
 * bot is not archived.
 */
export async function routinesVisibleTo<T extends Row>(
  prisma: Pick<PrismaClient, "bot" | "thread">,
  actor: Actor,
  rows: T[],
  activeBotOnly: boolean,
): Promise<T[]> {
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
