import { randomUUID } from "node:crypto";
import { createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeAuditForwardingContract } from "../contract/audit-forwarding-contract.js";
import { createPostgresAuditForwardingStore } from "./audit-forwarding-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeAuditForwardingContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const id = `test-${randomUUID()}`;
    const store = createPostgresAuditForwardingStore(prisma, id);
    const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
    return {
      store: {
        load: () => inSystem(() => store.load()),
        recordFailure: (input) => inSystem(() => store.recordFailure(input)),
        recordDelivered: (cursor) => inSystem(() => store.recordDelivered(cursor)),
      },
    };
  },
  enabled,
);
