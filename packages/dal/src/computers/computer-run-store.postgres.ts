import type { Db } from "@rakazo/db";
import {
  reconcileComputerRuns,
  recordComputerRunEnd,
  recordComputerRunSeen,
  recordComputerRunStart,
} from "@rakazo/db";
import type { ComputerRunStore } from "./computer-run-store.js";

type Prisma = Pick<Db, "computerRun" | "$executeRaw">;

/**
 * Today's behaviour behind the interface: the `computer_runs` table. The close-and-open SQL
 * (partial index `computer_runs_open_idx`, `COALESCE`, a join to `computers`) stays in
 * `packages/db/src/computers/computer-runs.ts`, which this wraps unchanged.
 */
export function createPostgresComputerRunStore(prisma: Prisma): ComputerRunStore {
  return {
    recordStart: (computer, startedAt, previousEnd) =>
      recordComputerRunStart(prisma, computer, startedAt, previousEnd),
    recordSeen: (computer) => recordComputerRunSeen(prisma, computer),
    recordEnd: (computer, reason) => recordComputerRunEnd(prisma, computer, reason),
    reconcile: (now) => reconcileComputerRuns(prisma, now),
    async list(computerId) {
      return prisma.computerRun.findMany({
        where: { computerId },
        orderBy: { startedAt: "asc" },
        select: {
          computerId: true,
          spaceId: true,
          userId: true,
          kind: true,
          size: true,
          providerRef: true,
          ownConnection: true,
          startedAt: true,
          endedAt: true,
          endReason: true,
          lastSeenAt: true,
        },
      });
    },
    async ownConnectionOf(computerId, providerRef) {
      const run = await prisma.computerRun.findFirst({
        where: { computerId, providerRef },
        orderBy: { startedAt: "desc" },
        select: { ownConnection: true },
      });
      return run?.ownConnection;
    },
  };
}
