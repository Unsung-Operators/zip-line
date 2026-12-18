import { escapeSearchWildcards } from "@rakazo/core";
import type { Db } from "@rakazo/db";
import type { PageRecord, PageStore, PageVersionRecord } from "./page-store.js";

const PAGE_SELECT = {
  id: true,
  spaceId: true,
  userId: true,
  botId: true,
  groupId: true,
  memberUserId: true,
  title: true,
  icon: true,
  iconColor: true,
  visibility: true,
  pinnedAt: true,
  currentVersion: true,
  createdAt: true,
  updatedAt: true,
} as const;

/** Today's behaviour behind the interface: the `pages` and `page_versions` tables, read as the caller's tenant. */
export function createPostgresPageStore(prisma: Db): PageStore {
  return {
    async get(spaceId, id) {
      const row = await prisma.page.findFirst({ where: { id, spaceId }, select: PAGE_SELECT });
      return row ?? undefined;
    },
    async getVersion(spaceId, pageId, version) {
      const row = await prisma.pageVersion.findFirst({
        where: { pageId, version, page: { spaceId } },
      });
      return row ?? undefined;
    },
    async listVersions(spaceId, pageId) {
      return prisma.pageVersion.findMany({
        where: { pageId, page: { spaceId } },
        orderBy: { version: "desc" },
      });
    },
    async listReachable(scope, options) {
      const { after } = options;
      return prisma.page.findMany({
        where: {
          spaceId: scope.spaceId,
          userId: scope.userId,
          OR: scope.groupId
            ? [{ botId: scope.botId }, { groupId: scope.groupId }]
            : [{ botId: scope.botId }],
          AND: [
            {
              OR: [
                { memberUserId: null },
                ...(scope.memberUserId ? [{ memberUserId: scope.memberUserId }] : []),
              ],
            },
            ...(after
              ? [
                  {
                    OR: [
                      { updatedAt: { lt: after.updatedAt } },
                      { updatedAt: after.updatedAt, id: { lt: after.id } },
                    ],
                  },
                ]
              : []),
          ],
          ...(options.titleContains
            ? {
                title: {
                  contains: escapeSearchWildcards(options.titleContains),
                  mode: "insensitive" as const,
                },
              }
            : {}),
        },
        select: { id: true, title: true, visibility: true, updatedAt: true },
        orderBy: [{ updatedAt: "desc" }, { id: "desc" }],
        take: options.limit,
      });
    },
    async create(input) {
      const page = await prisma.page.create({
        data: {
          spaceId: input.spaceId,
          userId: input.userId,
          botId: input.botId ?? null,
          groupId: input.groupId ?? null,
          memberUserId: input.memberUserId ?? null,
          title: input.title,
          icon: input.icon ?? null,
          iconColor: input.iconColor ?? null,
          ...(input.visibility === undefined ? {} : { visibility: input.visibility }),
          currentVersion: 1,
          versions: {
            create: {
              version: 1,
              title: input.title,
              source: input.source,
              code: input.code,
              ...(input.images === undefined || input.images === null
                ? {}
                : { images: input.images as never }),
              abilities: [...(input.abilities ?? [])],
            },
          },
        },
        select: { ...PAGE_SELECT, versions: true },
      });
      const { versions, ...record } = page;
      return { page: record satisfies PageRecord, version: versions[0] as PageVersionRecord };
    },
    async saveVersion(input) {
      const run = async (db: Pick<Db, "page" | "pageVersion">) => {
        const current = await db.page.findFirst({
          where: { id: input.pageId, spaceId: input.spaceId },
          select: { title: true },
        });
        if (!current) return undefined;
        const version = input.expectedVersion + 1;
        const title = input.title ?? current.title;
        // The version check is the write's condition, so two saves never take the same number.
        const moved = await db.page.updateMany({
          where: {
            id: input.pageId,
            spaceId: input.spaceId,
            currentVersion: input.expectedVersion,
          },
          data: { currentVersion: version, updatedAt: new Date(), title },
        });
        if (moved.count === 0) return undefined;
        const created = await db.pageVersion.create({
          data: {
            pageId: input.pageId,
            version,
            title,
            source: input.source,
            code: input.code,
            ...(input.images === undefined || input.images === null
              ? {}
              : { images: input.images as never }),
            abilities: [...(input.abilities ?? [])],
          },
        });
        const page = await db.page.findFirstOrThrow({
          where: { id: input.pageId, spaceId: input.spaceId },
          select: PAGE_SELECT,
        });
        return { page, version: created as PageVersionRecord };
      };
      return prisma.$transaction((tx) => run(tx));
    },
    async remove(spaceId, id) {
      const { count } = await prisma.page.deleteMany({ where: { id, spaceId } });
      return count > 0;
    },
  };
}
