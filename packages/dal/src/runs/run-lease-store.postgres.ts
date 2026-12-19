import type { Db } from "@rakazo/db";
import type { RunLeaseStatus, RunLeaseStore } from "./run-lease-store.js";

type Prisma = Db;

/** Today's behaviour behind the interface: the `runs` table, claimed with one guarded update. */
export function createPostgresRunLeaseStore(prisma: Prisma): RunLeaseStore {
  const where = (ref: { spaceId: string; runId: string }) => ({
    id: ref.runId,
    spaceId: ref.spaceId,
  });
  const held = (
    ref: { spaceId: string; runId: string },
    holder: { workerId: string; fence: number },
  ) => ({ ...where(ref), leaseOwner: holder.workerId, leaseFence: holder.fence });

  return {
    async create(run) {
      await prisma.run.create({
        data: {
          id: run.runId,
          spaceId: run.spaceId,
          botId: run.botId,
          threadId: run.threadId,
          taskId: run.taskId,
          userId: run.userId,
          trigger: run.trigger,
          ...(run.routineId ? { routineId: run.routineId } : {}),
          status: "queued",
          wakeAt: run.wakeAt ?? null,
        },
      });
    },
    async get(ref) {
      const row = await prisma.run.findFirst({ where: where(ref) });
      if (!row) return undefined;
      return {
        status: row.status as RunLeaseStatus,
        leaseOwner: row.leaseOwner,
        fence: row.leaseFence,
        leaseExpiresAt: row.leaseExpiresAt,
        wakeAt: row.wakeAt,
      };
    },
    async getOutcome(ref) {
      const row = await prisma.run.findFirst({
        where: where(ref),
        select: { status: true, error: true, leaseExpiresAt: true },
      });
      return row ?? undefined;
    },
    async cancel(ref, options) {
      const result = await prisma.run.updateMany({
        where: { ...where(ref), status: { in: ["queued", "leased", "running"] } },
        data: {
          status: "cancelled",
          error: options?.error ?? null,
          leaseOwner: null,
          leaseExpiresAt: null,
          wakeAt: null,
          completedAt: new Date(),
        },
      });
      return result.count === 1;
    },
    async claim(ref, { workerId, now, leaseMs }) {
      const claimed = await prisma.run.updateMany({
        where: {
          ...where(ref),
          OR: [
            { status: "queued", OR: [{ wakeAt: null }, { wakeAt: { lte: now } }] },
            { status: { in: ["leased", "running"] }, leaseExpiresAt: { lte: now } },
          ],
        },
        data: {
          status: "leased",
          leaseOwner: workerId,
          leaseFence: { increment: 1 },
          leaseExpiresAt: new Date(now.getTime() + leaseMs),
          wakeAt: null,
          error: null,
        },
      });
      if (claimed.count !== 1) return undefined;
      const row = await prisma.run.findFirst({ where: where(ref) });
      // Another worker may have taken it over between the write and this read.
      if (!row || row.leaseOwner !== workerId) return undefined;
      return { fence: row.leaseFence };
    },
    async start(ref, holder) {
      const result = await prisma.run.updateMany({
        where: { ...held(ref, holder), status: "leased" },
        data: { status: "running" },
      });
      return result.count === 1;
    },
    async heartbeat(ref, holder) {
      const result = await prisma.run.updateMany({
        where: {
          ...held(ref, holder),
          status: { in: ["leased", "running"] },
          leaseExpiresAt: { gt: holder.now },
        },
        data: { leaseExpiresAt: new Date(holder.now.getTime() + holder.leaseMs) },
      });
      return result.count === 1;
    },
    async release(ref, holder, outcome) {
      const finished = outcome.status !== "queued";
      const result = await prisma.run.updateMany({
        where: { ...held(ref, holder), status: { in: ["leased", "running"] } },
        data: {
          status: outcome.status,
          leaseOwner: null,
          leaseExpiresAt: null,
          wakeAt: outcome.status === "queued" ? (outcome.wakeAt ?? null) : null,
          ...(finished ? { completedAt: new Date() } : {}),
        },
      });
      return result.count === 1;
    },
  };
}
