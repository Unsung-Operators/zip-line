import type { PrismaClient } from "../generated/prisma/client.js";

/**
 * The reconciler's scan of routines due soon, as it ran before the RoutineStore
 * (`DAL_ROUTINES_APPROVALS`): kept unchanged for when the flag is off.
 */
type RoutineReader = Pick<PrismaClient, "routine">;

export function listDueRoutineRows(
  prisma: RoutineReader,
  query: { until: Date; after?: { at: Date; id: string }; limit: number },
): Promise<Array<{ id: string; nextRunAt: Date | null }>> {
  const { after } = query;
  return prisma.routine.findMany({
    where: {
      AND: [
        {
          active: true,
          nextRunAt: { lte: query.until },
          // A paused Space's routines wait, due, until it resumes.
          space: { pausedAt: null },
        },
        ...(after
          ? [
              {
                OR: [
                  { nextRunAt: { gt: after.at } },
                  { nextRunAt: after.at, id: { gt: after.id } },
                ],
              },
            ]
          : []),
      ],
    },
    orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
    take: query.limit,
    select: { id: true, nextRunAt: true },
  });
}
