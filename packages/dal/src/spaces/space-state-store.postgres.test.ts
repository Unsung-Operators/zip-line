import { randomUUID } from "node:crypto";
import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeSpaceStateContract } from "../contract/space-state-contract.js";
import { createPostgresSpaceStateStore } from "./space-state-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeSpaceStateContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const provision = () =>
      runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, {
          provider: "sendblue",
          address: `+1559${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
        }),
      );
    const [a, b, c] = [await provision(), await provision(), await provision()];
    return {
      store: createPostgresSpaceStateStore(prisma),
      spaces: [a.spaceId, b.spaceId, c.spaceId],
      missingSpaceId: randomUUID(),
    };
  },
  enabled,
);
