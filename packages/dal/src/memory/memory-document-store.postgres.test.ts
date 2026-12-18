import { createDb, provisionMessagingIdentity, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMemoryDocumentContract } from "../contract/memory-document-contract.js";
import type { MemoryDocumentStore } from "./memory-document-store.js";
import { createPostgresMemoryDocumentStore } from "./memory-document-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeMemoryDocumentContract(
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
    const identity = await provision();
    const other = await provision();
    const store = createPostgresMemoryDocumentStore(prisma);
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: identity.spaceId, userId: identity.userId }, fn);
    const scoped: MemoryDocumentStore = {
      list: (s, f) => inTenant(() => store.list(s, f)),
      commit: (i) => inTenant(() => store.commit(i)),
      remove: (i) => inTenant(() => store.remove(i)),
      listRevisions: (s, d) => inTenant(() => store.listRevisions(s, d)),
    };
    return {
      store: scoped,
      spaceId: identity.spaceId,
      // Row-level security hides the other space from this tenant, as the contract expects.
      otherSpaceId: other.spaceId,
      userId: identity.userId,
      botId: identity.botId,
    };
  },
  enabled,
);
