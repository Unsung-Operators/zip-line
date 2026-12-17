import { asSystem, createDb } from "@rakazo/db";
import { afterAll, describe } from "vitest";
import { describeLocksContract } from "../contract/locks-contract.js";
import { createPostgresLocks } from "./locks.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);

const prefix = `contract:`;
let db: ReturnType<typeof createDb> | undefined;

describeLocksContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    return {
      locks: createPostgresLocks(prisma),
      lapse: async (key) => {
        await asSystem(prisma)
          .$executeRaw`UPDATE "leases" SET "expiresAt" = now() - interval '1 minute' WHERE "key" = ${key}`;
      },
    };
  },
  enabled ? describe : describe.skip,
);

afterAll(async () => {
  if (!db) return;
  await asSystem(db.prisma).$executeRaw`DELETE FROM "leases" WHERE "key" LIKE ${`${prefix}%`}`;
  await db.prisma.$disconnect();
  await db.pool.end();
});
