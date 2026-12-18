import { randomUUID } from "node:crypto";
import type { Db } from "@rakazo/db";
import type { OrganizationRecord, OrganizationStore } from "./organization-store.js";

const record = (row: Omit<OrganizationRecord, "allowedDomains"> & { allowedDomains: string[] }) =>
  ({
    id: row.id,
    name: row.name,
    slug: row.slug,
    logo: row.logo,
    metadata: row.metadata,
    allowedDomains: row.allowedDomains,
    createdAt: row.createdAt,
  }) satisfies OrganizationRecord;

const defined = <T extends object>(value: T): Partial<T> =>
  Object.fromEntries(Object.entries(value).filter(([, v]) => v !== undefined)) as Partial<T>;

/** Today's behaviour behind the interface: the `organization` table. */
export function createPostgresOrganizationStore(
  prisma: Pick<Db, "organization">,
): OrganizationStore {
  return {
    async create({ id, allowedDomains, createdAt, ...input }) {
      try {
        const row = await prisma.organization.create({
          data: {
            ...defined(input),
            id: id ?? randomUUID(),
            createdAt: createdAt ?? new Date(),
            ...(allowedDomains === undefined ? {} : { allowedDomains: [...allowedDomains] }),
          } as Parameters<typeof prisma.organization.create>[0]["data"],
        });
        return record(row);
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") return null;
        throw error;
      }
    },
    async get({ id }) {
      const row = await prisma.organization.findUnique({ where: { id } });
      return row ? record(row) : null;
    },
    async getBySlug({ slug }) {
      const row = await prisma.organization.findUnique({ where: { slug } });
      return row ? record(row) : null;
    },
    async listByIds({ ids }) {
      if (ids.length === 0) return [];
      const rows = await prisma.organization.findMany({ where: { id: { in: [...ids] } } });
      return rows.map(record);
    },
    async update({ id, changes }) {
      const { allowedDomains, ...rest } = changes;
      try {
        const row = await prisma.organization.update({
          where: { id },
          data: {
            ...defined(rest),
            ...(allowedDomains === undefined ? {} : { allowedDomains: [...allowedDomains] }),
          },
        });
        return record(row);
      } catch (error) {
        if ((error as { code?: string }).code === "P2025") return null;
        throw error;
      }
    },
  };
}
