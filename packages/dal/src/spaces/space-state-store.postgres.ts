import type { Db } from "@rakazo/db";
import { runAsSystem } from "@rakazo/db";
import type { SpaceStateStore } from "./space-state-store.js";

/** Today's behaviour behind the interface: `spaces.pausedAt`, read as the system for the batch. */
export function createPostgresSpaceStateStore(prisma: Db): SpaceStateStore {
  return {
    async pausedSpaces(spaceIds) {
      if (spaceIds.length === 0) return new Set();
      const rows = await runAsSystem("find paused spaces", () =>
        prisma.space.findMany({
          where: { id: { in: [...spaceIds] }, pausedAt: { not: null } },
          select: { id: true },
        }),
      );
      return new Set(rows.map((row) => row.id));
    },
    async setPaused(spaceId, paused) {
      await runAsSystem("pause or resume a space", async () => {
        if (paused) {
          await prisma.space.updateMany({
            where: { id: spaceId, pausedAt: null },
            data: { pausedAt: new Date() },
          });
        } else {
          await prisma.space.updateMany({ where: { id: spaceId }, data: { pausedAt: null } });
        }
      });
    },
  };
}
