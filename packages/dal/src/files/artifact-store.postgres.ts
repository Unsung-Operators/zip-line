import type { Db } from "@rakazo/db";
import type { ArtifactStore } from "./artifact-store.js";

/** Today's behaviour behind the interface: the `artifacts` table, read as the caller's tenant. */
export function createPostgresArtifactStore(prisma: Db): ArtifactStore {
  return {
    async get(spaceId, id) {
      const row = await prisma.artifact.findFirst({ where: { id, spaceId } });
      return row ?? undefined;
    },
    async getMany(spaceId, ids) {
      if (ids.length === 0) return [];
      return prisma.artifact.findMany({ where: { id: { in: [...ids] }, spaceId } });
    },
    create(input) {
      return prisma.artifact.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId ?? null,
          groupId: input.groupId ?? null,
          runId: input.runId ?? null,
          memberUserId: input.memberUserId ?? null,
          name: input.name,
          description: input.description ?? null,
          mimeType: input.mimeType,
          size: input.size,
          hash: input.hash,
          storageKey: input.storageKey,
          rootArtifactId: input.rootArtifactId ?? null,
          version: input.version ?? 1,
        },
      });
    },
    async remove(spaceId, id) {
      const existing = await prisma.artifact.findFirst({ where: { id, spaceId } });
      if (!existing) return undefined;
      const { count } = await prisma.artifact.deleteMany({ where: { id, spaceId } });
      return count === 0 ? undefined : existing;
    },
  };
}
