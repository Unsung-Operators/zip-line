import { createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeSpendCapContract } from "../contract/spend-cap-contract.js";
import { createPostgresSpendCapStore } from "./spend-cap-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeSpendCapContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const inner = createPostgresSpendCapStore(db.prisma);
    // Speech spend is charged by the worker for the organization, so it runs as the system.
    const system = <T>(fn: () => Promise<T>) => runAsSystem("spend cap store contract", fn);
    return {
      store: {
        charge: (input) => system(() => inner.charge(input)),
        spent: (organizationId, period) => system(() => inner.spent(organizationId, period)),
      },
    };
  },
  enabled,
);
