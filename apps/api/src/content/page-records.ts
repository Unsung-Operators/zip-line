import type { Dal } from "@rakazo/dal";
import { createPostgresPageStore, PAGE_STORE } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/** The page records on the configured backend; Postgres when the app runs without a DAL. */
export function pageRecords(deps: {
  prisma: Pick<PrismaClient, "page" | "pageVersion">;
  dal?: Dal;
}) {
  return deps.dal
    ? deps.dal.store(PAGE_STORE)
    : createPostgresPageStore(deps.prisma as PrismaClient);
}
