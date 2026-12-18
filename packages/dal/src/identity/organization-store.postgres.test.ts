import { createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeOrganizationContract } from "../contract/organization-contract.js";
import { createPostgresOrganizationStore } from "./organization-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeOrganizationContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const store = createPostgresOrganizationStore(db.prisma);
    return {
      store: {
        create: (i) => inSystem(() => store.create(i)),
        get: (i) => inSystem(() => store.get(i)),
        getBySlug: (i) => inSystem(() => store.getBySlug(i)),
        listByIds: (i) => inSystem(() => store.listByIds(i)),
        update: (i) => inSystem(() => store.update(i)),
      },
    };
  },
  enabled,
);
