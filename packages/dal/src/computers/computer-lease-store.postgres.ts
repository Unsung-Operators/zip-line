import type { Db } from "@rakazo/db";
import type { ComputerLeaseSelector, ComputerLeaseStore } from "./computer-lease-store.js";

type Prisma = Pick<Db, "computerExecutionLease">;

const isUniqueViolation = (error: unknown) => (error as { code?: string }).code === "P2002";

const COLUMNS = {
  computerId: true,
  botId: true,
  runId: true,
  fence: true,
  expiresAt: true,
  createdAt: true,
  updatedAt: true,
} as const;

function where(selector: Omit<ComputerLeaseSelector, "liveAt"> & { liveAt?: Date }) {
  if (!selector.computerId && !selector.botIds && !selector.runIds) {
    throw new Error("A lease selector needs a computer, bots or runs.");
  }
  return {
    ...(selector.computerId ? { computerId: selector.computerId } : {}),
    ...(selector.botIds || selector.exceptBotId
      ? {
          botId: {
            ...(selector.botIds ? { in: [...selector.botIds] } : {}),
            ...(selector.exceptBotId ? { not: selector.exceptBotId } : {}),
          },
        }
      : {}),
    ...(selector.runIds || selector.exceptRunId
      ? {
          runId: {
            ...(selector.runIds ? { in: [...selector.runIds] } : {}),
            ...(selector.exceptRunId ? { not: selector.exceptRunId } : {}),
          },
        }
      : {}),
    ...(selector.fence === undefined ? {} : { fence: selector.fence }),
    ...(selector.liveAt ? { expiresAt: { gt: selector.liveAt } } : {}),
  };
}

/**
 * Today's behaviour behind the interface: the `computer_execution_leases` table through Prisma.
 * Pass a transaction client to take part in the caller's transaction (acquire runs inside the
 * lifecycle code's row locks).
 */
export function createPostgresComputerLeaseStore(prisma: Prisma): ComputerLeaseStore {
  return {
    async get(computerId, botId) {
      return (
        (await prisma.computerExecutionLease.findUnique({
          where: { computerId_botId: { computerId, botId } },
          select: COLUMNS,
        })) ?? undefined
      );
    },
    async list(selector) {
      return prisma.computerExecutionLease.findMany({ where: where(selector), select: COLUMNS });
    },
    async acquire(input) {
      const [reused] = await prisma.computerExecutionLease.updateManyAndReturn({
        where: {
          computerId: input.computerId,
          botId: input.botId,
          OR: [
            { expiresAt: { lte: input.now } },
            ...(input.reclaimOwnRun ? [{ runId: input.runId }] : []),
          ],
        },
        data: { runId: input.runId, expiresAt: input.expiresAt, fence: { increment: 1 } },
        select: { fence: true },
      });
      if (reused) return reused.fence;
      // Nothing reusable: either another run's live lease is there, or this is the first lease.
      const held = await prisma.computerExecutionLease.findUnique({
        where: { computerId_botId: { computerId: input.computerId, botId: input.botId } },
        select: { id: true },
      });
      if (held) return undefined;
      const fence =
        typeof input.firstFence === "function" ? await input.firstFence() : input.firstFence;
      try {
        const created = await prisma.computerExecutionLease.create({
          data: {
            computerId: input.computerId,
            botId: input.botId,
            runId: input.runId,
            fence,
            expiresAt: input.expiresAt,
          },
          select: { fence: true },
        });
        return created.fence;
      } catch (error) {
        // The row exists and is another run's live lease.
        if (isUniqueViolation(error)) return undefined;
        throw error;
      }
    },
    async extend(holder, now, expiresAt) {
      const result = await prisma.computerExecutionLease.updateMany({
        where: {
          computerId: holder.computerId,
          botId: holder.botId,
          runId: holder.runId,
          fence: holder.fence,
          expiresAt: { gt: now },
        },
        data: { expiresAt },
      });
      return result.count === 1;
    },
    async expire(selector) {
      const result = await prisma.computerExecutionLease.updateMany({
        // A tombstone stays as it is, so only leases not yet expired count as changed.
        where: { ...where(selector), expiresAt: { gt: new Date(0) } },
        data: { expiresAt: new Date(0) },
      });
      return result.count;
    },
    async deleteForBots(botIds) {
      await prisma.computerExecutionLease.deleteMany({ where: { botId: { in: [...botIds] } } });
    },
  };
}
