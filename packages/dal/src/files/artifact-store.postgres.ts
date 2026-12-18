import type { Db } from "@rakazo/db";
import type { ArtifactStore } from "./artifact-store.js";

const visibleTo = (userId: string) => ({ OR: [{ memberUserId: null }, { memberUserId: userId }] });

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
    listForBot(spaceId, botId, filter) {
      return prisma.artifact.findMany({
        where: {
          botId,
          groupId: null,
          spaceId,
          AND: [visibleTo(filter.viewerUserId)],
          mimeType: { notIn: [...filter.excludeMimeTypes] },
        },
      });
    },
    async listFamily(spaceId, familyId, filter) {
      const anchor = await prisma.artifact.findFirst({
        where: {
          id: familyId,
          spaceId,
          AND: [visibleTo(filter.viewerUserId)],
          mimeType: { notIn: [...filter.excludeMimeTypes] },
        },
        select: { id: true, rootArtifactId: true },
      });
      if (!anchor) return undefined;
      const rootId = anchor.rootArtifactId ?? anchor.id;
      return prisma.artifact.findMany({
        where: {
          spaceId,
          AND: [visibleTo(filter.viewerUserId)],
          OR: [{ id: rootId }, { rootArtifactId: rootId }],
        },
        orderBy: { version: "desc" },
      });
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
