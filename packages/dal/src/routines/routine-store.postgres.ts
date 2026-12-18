import type { Db, Prisma } from "@rakazo/db";
import { Prisma as PrismaRuntime, runAsSystem } from "@rakazo/db";
import type { RoutinePatch, RoutineRecord, RoutineStore } from "./routine-store.js";

type Row = NonNullable<Awaited<ReturnType<Db["routine"]["findFirst"]>>>;

function toRecord(row: Row): RoutineRecord {
  return { ...row, threadMode: row.threadMode as RoutineRecord["threadMode"] };
}

/** Nullable JSON columns store SQL NULL, not the JSON value null. */
const jsonOrNull = (value: unknown) =>
  value === null ? PrismaRuntime.DbNull : (value as Prisma.InputJsonValue);

function data(patch: RoutinePatch): Prisma.RoutineUncheckedUpdateManyInput {
  const { historyControls, watch, watchState, crons, eventFilters, ...rest } = patch;
  return {
    ...rest,
    ...(crons === undefined ? {} : { crons: [...crons] }),
    ...(eventFilters === undefined ? {} : { eventFilters: eventFilters as Prisma.InputJsonValue }),
    ...(historyControls === undefined ? {} : { historyControls: jsonOrNull(historyControls) }),
    ...(watch === undefined ? {} : { watch: jsonOrNull(watch) }),
    ...(watchState === undefined ? {} : { watchState: jsonOrNull(watchState) }),
  };
}

/** Today's behaviour behind the interface: the `routines` table, read and written as the system with the Space in every where. */
export function createPostgresRoutineStore(prisma: Pick<Db, "routine">): RoutineStore {
  const system = <T>(purpose: string, work: () => Promise<T>) => runAsSystem(purpose, work);
  return {
    get(spaceId, id) {
      return system("read a routine", async () => {
        const row = await prisma.routine.findFirst({ where: { id, spaceId } });
        return row ? toRecord(row) : undefined;
      });
    },
    list(scope) {
      return system("list routines", async () =>
        (
          await prisma.routine.findMany({
            where: {
              spaceId: scope.spaceId,
              ...(scope.botId === undefined ? {} : { botId: scope.botId }),
              ...(scope.memberUserId === undefined ? {} : { memberUserId: scope.memberUserId }),
            },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })
        ).map(toRecord),
      );
    },
    create(input) {
      return system("create a routine", async () => {
        const { historyControls, watch, watchState, crons, eventFilters, ...rest } = input;
        const row = await prisma.routine.create({
          data: {
            ...rest,
            ...(crons === undefined ? {} : { crons: [...crons] }),
            ...(eventFilters === undefined
              ? {}
              : { eventFilters: eventFilters as Prisma.InputJsonValue }),
            ...(historyControls == null
              ? {}
              : { historyControls: historyControls as Prisma.InputJsonValue }),
            ...(watch == null ? {} : { watch: watch as Prisma.InputJsonValue }),
            ...(watchState == null ? {} : { watchState: watchState as Prisma.InputJsonValue }),
          },
        });
        return toRecord(row);
      });
    },
    update(spaceId, id, patch) {
      return system("update a routine", async () => {
        // The Space is part of the write, so the routine cannot change hands between a read and it.
        const [row] = await prisma.routine.updateManyAndReturn({
          where: { id, spaceId },
          data: data(patch),
        });
        return row ? toRecord(row) : undefined;
      });
    },
    remove(spaceId, id) {
      return system("delete a routine", async () => {
        const existing = await prisma.routine.findFirst({ where: { id, spaceId } });
        if (!existing) return undefined;
        const { count } = await prisma.routine.deleteMany({ where: { id, spaceId } });
        return count === 0 ? undefined : toRecord(existing);
      });
    },
    listDue(now, limit) {
      return system("list due routines", async () =>
        (
          await prisma.routine.findMany({
            where: { active: true, nextRunAt: { lte: now } },
            orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
            take: limit,
          })
        ).map(toRecord),
      );
    },
    advance(spaceId, id, step) {
      return system("advance a routine", async () => {
        const { count } = await prisma.routine.updateMany({
          where: { id, spaceId, nextRunAt: step.expectedNextRunAt },
          data: { nextRunAt: step.nextRunAt, lastRunAt: step.lastRunAt },
        });
        return count > 0;
      });
    },
  };
}
