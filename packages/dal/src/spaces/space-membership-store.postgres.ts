import type { Db } from "@rakazo/db";
import type { SpaceMembershipStore } from "./space-membership-store.js";

/** Today's behaviour behind the interface: the `space_members` table, read as the caller's tenant. */
export function createPostgresSpaceMembershipStore(prisma: Db): SpaceMembershipStore {
  return {
    async get(ref) {
      const row = await prisma.spaceMember.findUnique({
        where: { spaceId_userId: { spaceId: ref.spaceId, userId: ref.userId } },
        select: { userId: true, role: true },
      });
      return row ?? undefined;
    },
    async isShared(spaceId) {
      return (await prisma.spaceMember.count({ where: { spaceId }, take: 2 })) > 1;
    },
    async list(spaceId) {
      return prisma.spaceMember.findMany({
        where: { spaceId },
        select: { userId: true, role: true },
      });
    },
  };
}
