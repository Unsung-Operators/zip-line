import type { Db } from "@rakazo/db";
import type {
  ComputerCreate,
  ComputerGuard,
  ComputerPatch,
  ComputerRow,
  ComputerStore,
  RunningComputer,
} from "./computer-store.js";

type Prisma = Pick<Db, "computer">;

const isMissingRow = (error: unknown) => (error as { code?: string }).code === "P2025";
const isUniqueViolation = (error: unknown) => (error as { code?: string }).code === "P2002";

/** The Prisma `where` for a guard. Fields the guard leaves out are not constrained. */
function guardWhere(id: string, guard: ComputerGuard | undefined) {
  return {
    id,
    ...(guard?.state === undefined
      ? {}
      : { state: typeof guard.state === "string" ? guard.state : { in: [...guard.state] } }),
    ...(guard?.updatedAt === undefined ? {} : { updatedAt: guard.updatedAt }),
    ...(guard?.maintenanceId === undefined ? {} : { maintenanceId: guard.maintenanceId }),
    ...(guard?.providerRef === undefined ? {} : { providerRef: guard.providerRef }),
    ...(guard?.controlLeaseId === undefined ? {} : { controlLeaseId: guard.controlLeaseId }),
  };
}

/**
 * Today's behaviour behind the interface: the `computers` table through Prisma. `update` is the
 * `updateMany({ where: { id, state, updatedAt, ... } })` compare-and-set the lifecycle code
 * already relies on. Pass a transaction client to take part in the caller's transaction.
 */
export function createPostgresComputerStore(prisma: Prisma): ComputerStore {
  const find = async (where: { id: string } | { scopeKey: string } | { homeKey: string }) =>
    (await prisma.computer.findUnique({ where })) ?? undefined;
  return {
    get: (id) => find({ id }),
    getByScopeKey: (scopeKey) => find({ scopeKey }),
    getByHomeKey: (homeKey) => find({ homeKey }),
    async ensure(input: ComputerCreate): Promise<ComputerRow> {
      const existing = await find({ scopeKey: input.scopeKey });
      if (existing) return existing;
      try {
        return await prisma.computer.create({
          data: {
            spaceId: input.spaceId,
            userId: input.userId,
            scope: input.scope,
            scopeKey: input.scopeKey,
            homeKey: input.homeKey,
            kind: input.kind,
            ...(input.memberBotId ? { memberBotId: input.memberBotId } : {}),
          },
        });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // Lost a race on the scope key: the winner's row is the answer. Otherwise the home key
        // belongs to another computer, which is the caller's to resolve.
        const winner = await find({ scopeKey: input.scopeKey });
        if (winner) return winner;
        throw new Error(`Home key ${input.homeKey} already belongs to another computer`);
      }
    },
    async update(id, patch: ComputerPatch, guard) {
      const result = await prisma.computer.updateMany({
        where: guardWhere(id, guard),
        data: patch,
      });
      return result.count === 1;
    },
    async delete(id) {
      try {
        await prisma.computer.delete({ where: { id } });
        return true;
      } catch (error) {
        if (isMissingRow(error)) return false;
        throw error;
      }
    },
    async listRunning(): Promise<RunningComputer[]> {
      const rows = await prisma.computer.findMany({
        where: {
          state: { in: ["running", "suspending"] },
          runningSince: { not: null },
          kind: { not: "desktop" },
        },
      });
      return rows.filter((row): row is RunningComputer => row.runningSince !== null);
    },
  };
}
