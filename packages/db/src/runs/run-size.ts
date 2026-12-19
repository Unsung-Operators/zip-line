import { resolveRunSize } from "@rakazo/contracts";
import type { PrismaClient } from "../database/client.js";
import { runAsSystem } from "../database/row-security.js";

/**
 * Picks the Lambda executor size for a run (the size a webhook call stored on the run, else its
 * thread's, else its bot's, else `deploymentDefault`) and records it on the run. Null when the
 * run is gone.
 */
export function assignRunSize(
  prisma: PrismaClient,
  runId: string,
  deploymentDefault: string,
): Promise<string | null> {
  return runAsSystem("run size", async () => {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: {
        runSize: true,
        thread: { select: { runSize: true } },
        bot: { select: { runSize: true } },
      },
    });
    if (!run) return null;
    const size = resolveRunSize(
      { webhook: run.runSize, thread: run.thread.runSize, bot: run.bot.runSize },
      deploymentDefault,
    );
    if (size !== run.runSize)
      await prisma.run.update({ where: { id: runId }, data: { runSize: size } });
    return size;
  });
}

/** Sets or clears (null) the bot's run size; false when the caller does not own the bot. */
export async function setBotRunSize(
  prisma: PrismaClient,
  owner: { botId: string; spaceId: string; userId: string },
  size: string | null,
): Promise<boolean> {
  const { count } = await prisma.bot.updateMany({
    where: { id: owner.botId, spaceId: owner.spaceId, userId: owner.userId },
    data: { runSize: size },
  });
  return count > 0;
}

/** Sets or clears (null) the thread's run size; false when the thread is not in the space. */
export async function setThreadRunSize(
  prisma: PrismaClient,
  thread: { threadId: string; spaceId: string },
  size: string | null,
): Promise<boolean> {
  const { count } = await prisma.thread.updateMany({
    where: { id: thread.threadId, spaceId: thread.spaceId },
    data: { runSize: size },
  });
  return count > 0;
}

/** The sizes that decide whether a run may move to a larger tier (S4): its own and its thread's and bot's. */
export function findRunSizes(
  prisma: PrismaClient,
  runId: string,
): Promise<{ run: string | null; thread: string | null; bot: string | null } | null> {
  return runAsSystem("run upsize", async () => {
    const run = await prisma.run.findUnique({
      where: { id: runId },
      select: {
        runSize: true,
        thread: { select: { runSize: true } },
        bot: { select: { runSize: true } },
      },
    });
    return run ? { run: run.runSize, thread: run.thread.runSize, bot: run.bot.runSize } : null;
  });
}

/** Moves the run to `size`; the next dispatch keeps it, since a size on the run wins. */
export async function setRunSize(prisma: PrismaClient, runId: string, size: string): Promise<void> {
  await runAsSystem("run upsize", () =>
    prisma.run.update({ where: { id: runId }, data: { runSize: size } }),
  );
}
