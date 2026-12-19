import type { PrismaClient } from "../generated/prisma/client.js";

/**
 * Single-routine reads for callers that can move onto the RoutineStore (`DAL_ROUTINES_APPROVALS`).
 * These are the Postgres queries those callers ran before, unchanged, for when the flag is off.
 */
type RoutineReader = Pick<PrismaClient, "routine">;

/** Who wrote the routine. */
export function readRoutineOwner(prisma: RoutineReader, id: string) {
  return prisma.routine.findUnique({ where: { id }, select: { userId: true } });
}

/** What a routine's run is told about its schedule. */
export function readRoutineSchedule(prisma: RoutineReader, id: string) {
  return prisma.routine.findUnique({
    where: { id },
    select: {
      name: true,
      timezone: true,
      crons: true,
      watch: true,
      endsAt: true,
      active: true,
      nextRunAt: true,
    },
  });
}

/** The prompt of a routine of this bot in this Space, in the group thread when one is given. */
export function readRoutinePrompt(
  prisma: RoutineReader,
  target: { id: string; spaceId: string; botId: string; threadId?: string | null },
) {
  return prisma.routine.findFirst({
    where: {
      id: target.id,
      spaceId: target.spaceId,
      botId: target.botId,
      ...(target.threadId ? { threadId: target.threadId } : {}),
    },
    select: { prompt: true },
  });
}

/** The whole routine by id, or null (the query behind `routineById` without the RoutineStore). */
export function findRoutineRow(prisma: Pick<PrismaClient, "routine">, id: string) {
  return prisma.routine.findUnique({ where: { id } });
}
