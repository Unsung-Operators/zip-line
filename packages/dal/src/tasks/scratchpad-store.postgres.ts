import type { Db } from "@rakazo/db";
import type { ScratchpadItemRecord, ScratchpadScope, ScratchpadStore } from "./scratchpad-store.js";

function where(scope: ScratchpadScope, id?: string) {
  return {
    ...(id === undefined ? {} : { id }),
    spaceId: scope.spaceId,
    botId: scope.botId,
    memberUserId: scope.memberUserId,
  };
}

function statusFilter(statuses: readonly string[] | undefined) {
  if (!statuses) return {};
  return statuses.length === 1 ? { status: statuses[0] } : { status: { in: [...statuses] } };
}

/** Today's behaviour behind the interface: the `scratchpad_items` table, read as the caller's tenant. */
export function createPostgresScratchpadStore(prisma: Db): ScratchpadStore {
  return {
    async list(scope, options) {
      return prisma.scratchpadItem.findMany({
        where: {
          ...where(scope),
          ...statusFilter(options?.statuses),
        },
        orderBy: [{ updatedAt: "desc" }, { createdAt: "desc" }],
      });
    },
    count(scope, status) {
      return prisma.scratchpadItem.count({ where: { ...where(scope), status } });
    },
    async get(scope, id) {
      const row = await prisma.scratchpadItem.findFirst({ where: where(scope, id) });
      return row ?? undefined;
    },
    create(scope, input) {
      return prisma.scratchpadItem.create({
        data: {
          spaceId: scope.spaceId,
          botId: scope.botId,
          memberUserId: scope.memberUserId,
          userId: input.userId,
          title: input.title,
          status: input.status,
          notes: input.notes,
        },
      });
    },
    async update(scope, id, patch) {
      // The scope is part of the write, so the item cannot change hands between a read and it.
      const [row] = await prisma.scratchpadItem.updateManyAndReturn({
        where: where(scope, id),
        data: patch,
      });
      return row;
    },
    async remove(scope, id) {
      const existing = await prisma.scratchpadItem.findFirst({ where: where(scope, id) });
      if (!existing) return undefined;
      const { count } = await prisma.scratchpadItem.deleteMany({ where: where(scope, id) });
      return count === 0 ? undefined : (existing satisfies ScratchpadItemRecord);
    },
  };
}
