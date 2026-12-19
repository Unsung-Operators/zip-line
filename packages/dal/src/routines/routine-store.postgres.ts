import type { Db, Prisma } from "@rakazo/db";
import { Prisma as PrismaRuntime, runAsSystem } from "@rakazo/db";
import type {
  RoutinePatch,
  RoutineRecord,
  RoutineRemoveOptions,
  RoutineStore,
  RoutineUpdateOptions,
  RunActivityGuard,
} from "./routine-store.js";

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

/** The fields of a write's `expect`, as where conditions. */
function expectWhere(expect: RoutineUpdateOptions["expect"]): Prisma.RoutineWhereInput {
  if (!expect) return {};
  return {
    ...(expect.updatedAt === undefined ? {} : { updatedAt: expect.updatedAt }),
    ...(expect.modelProvider === undefined ? {} : { modelProvider: expect.modelProvider }),
    ...(expect.modelId === undefined ? {} : { modelId: expect.modelId }),
    ...(expect.thinkingLevel === undefined ? {} : { thinkingLevel: expect.thinkingLevel }),
    ...(expect.nextRunAt === undefined ? {} : { nextRunAt: expect.nextRunAt }),
    ...(expect.active === undefined ? {} : { active: expect.active }),
    ...(expect.userId === undefined ? {} : { userId: expect.userId }),
    ...(expect.endsAt === undefined ? {} : { endsAt: expect.endsAt }),
  };
}

/** The routine has no run that is in a guarded status or was touched after the guard's time. */
function quietWhere(guard: RunActivityGuard): Prisma.RoutineWhereInput {
  const active = { status: { in: [...guard.statuses] } };
  return {
    runs: {
      none: guard.updatedAfter
        ? { OR: [active, { updatedAt: { gt: guard.updatedAfter } }] }
        : active,
    },
  };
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
export function createPostgresRoutineStore(
  prisma: Pick<Db, "routine" | "$transaction">,
): RoutineStore {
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
    update(spaceId, id, patch, options: RoutineUpdateOptions = {}) {
      return system("update a routine", async () => {
        const { expect } = options;
        // The Space is part of the write, so the routine cannot change hands between a read and it.
        const write = async (client: Pick<Db, "routine">) => {
          const [row] = await client.routine.updateManyAndReturn({
            where: {
              id,
              spaceId,
              ...(options.requireActiveBot ? { bot: { archivedAt: null } } : {}),
              ...expectWhere(expect),
            },
            data: data(patch),
          });
          return row ? toRecord(row) : undefined;
        };
        if (!options.resetComputerPromptHash) {
          await options.beforeWrite?.();
          return write(prisma);
        }
        return prisma.$transaction(async (tx) => {
          const owner = await tx.routine.findFirst({
            where: { id, spaceId },
            select: { userId: true },
          });
          if (!owner) return undefined;
          // The lock a device change takes: it lands before the check below or clears the approval after.
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('routine_computer'), hashtext(${owner.userId}))`;
          await options.beforeWrite?.();
          // The table's trigger clears an approval left unchanged by a rename; this write approves
          // the routine afresh, so it starts from none.
          await tx.$executeRaw`UPDATE "routines" SET "computerPromptHash" = NULL WHERE "id" = ${id} AND "spaceId" = ${spaceId}`;
          return write(tx);
        });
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
    removeIf(spaceId, id, options: RoutineRemoveOptions) {
      return system("delete a routine if it still qualifies", async () => {
        const existing = await prisma.routine.findFirst({ where: { id, spaceId } });
        if (!existing) return undefined;
        // One statement: the conditions and the absence of busy runs are checked as it deletes.
        const { count } = await prisma.routine.deleteMany({
          where: {
            id,
            spaceId,
            ...expectWhere(options.expect),
            ...(options.noRunActivity ? quietWhere(options.noRunActivity) : {}),
          },
        });
        return count === 0 ? undefined : toRecord(existing);
      });
    },
    listEnded(query) {
      return system("list ended routines", async () => {
        if (query.limit <= 0) return [];
        const rows = await prisma.routine.findMany({
          where: {
            active: true,
            nextRunAt: null,
            endsAt: { not: null },
            ...(query.quiet ? quietWhere(query.quiet) : {}),
          },
          orderBy: [{ endsAt: "asc" }, { id: "asc" }],
          take: query.limit,
        });
        return rows.map(toRecord);
      });
    },
    listBackedOff(userId) {
      return system("list backed-off routines", async () =>
        (
          await prisma.routine.findMany({
            where: { userId, accountFailures: { gt: 0 } },
            orderBy: [{ createdAt: "asc" }, { id: "asc" }],
          })
        ).map(toRecord),
      );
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
