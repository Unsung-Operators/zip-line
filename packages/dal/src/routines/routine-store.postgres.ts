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

const encodeCursor = (at: Date, id: string) =>
  Buffer.from(JSON.stringify([at.getTime(), id])).toString("base64url");

function decodeCursor(cursor: string): { at: Date; id: string } {
  try {
    const [ms, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [number, string];
    if (Number.isFinite(ms) && typeof id === "string") return { at: new Date(ms), id };
  } catch {
    // falls through to the error below
  }
  throw new Error("Invalid routine due cursor.");
}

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
            // Neither column has a database default, so they are always written.
            crons: [...(crons ?? [])],
            eventFilters: (eventFilters ?? {}) as Prisma.InputJsonValue,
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
    listDue(query) {
      return system("list due routines", async () => {
        if (query.limit <= 0) return { items: [] };
        const cursor = query.cursor ? decodeCursor(query.cursor) : undefined;
        const until = new Date(query.now.getTime() + (query.lookahead ?? 0));
        const rows = await prisma.routine.findMany({
          where: {
            AND: [
              {
                active: true,
                nextRunAt: { lte: until },
                ...(query.excludePausedSpaces ? { space: { pausedAt: null } } : {}),
              },
              ...(cursor
                ? [
                    {
                      OR: [
                        { nextRunAt: { gt: cursor.at } },
                        { nextRunAt: cursor.at, id: { gt: cursor.id } },
                      ],
                    },
                  ]
                : []),
            ],
          },
          orderBy: [{ nextRunAt: "asc" }, { id: "asc" }],
          // One more than a page tells whether another page exists.
          take: query.limit + 1,
        });
        const items = rows.slice(0, query.limit).map(toRecord);
        const last = items.at(-1);
        return rows.length > query.limit && last?.nextRunAt
          ? { items, nextCursor: encodeCursor(last.nextRunAt, last.id) }
          : { items };
      });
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
