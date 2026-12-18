import { randomUUID } from "node:crypto";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeUsageContract } from "../contract/usage-contract.js";
import { createPostgresUsageStore } from "./usage-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeUsageContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const provision = async () => {
      const address = `+1559${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`;
      return runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
      );
    };
    const first = await provision();
    const second = await provision();
    const third = await provision();
    const spaceIds = [first.spaceId, second.spaceId, third.spaceId];
    const inner = createPostgresUsageStore(prisma);
    // Usage is recorded by the worker and read by billing across spaces, so it runs as the system.
    const system = <T>(fn: () => Promise<T>) => runAsSystem("usage store contract", fn);
    return {
      store: {
        append: (entry) => system(() => inner.append(entry)),
        listRecent: (scope, limit) => system(() => inner.listRecent(scope, limit)),
        summarize: (scope) => system(() => inner.summarize(scope)),
      },
      scope: { spaceId: first.spaceId, userId: first.userId },
      otherSpace: { spaceId: second.spaceId, userId: second.userId },
      otherUser: { spaceId: first.spaceId, userId: third.userId },
      callId: () => `call-${randomUUID()}`,
      cleanup: async () => {
        await runAsSystem("test cleanup", () =>
          asSystem(prisma).usageRecord.deleteMany({ where: { spaceId: { in: spaceIds } } }),
        );
      },
    };
  },
  enabled,
);
