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
    // The store runs inside the caller's context; the contract spans several spaces, so use system.
    const inner = createPostgresUsageStore(prisma);
    const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test usage store", fn);
    return {
      store: {
        append: (e) => inSystem(() => inner.append(e)),
        listRecent: (s, l) => inSystem(() => inner.listRecent(s, l)),
        summarize: (s) => inSystem(() => inner.summarize(s)),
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
