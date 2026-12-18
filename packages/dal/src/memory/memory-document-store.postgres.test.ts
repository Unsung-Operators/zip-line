import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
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
    // A new account starts with a MEMORY.md; the contract counts only the documents it writes.
    await runAsSystem("test fixture", () =>
      asSystem(prisma).memoryDocument.deleteMany({
        where: { spaceId: { in: [identity.spaceId, other.spaceId] } },
      }),
    );
    const store = createPostgresMemoryDocumentStore(prisma);
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: identity.spaceId, userId: identity.userId }, fn);
    const scoped: MemoryDocumentStore = {
      list: (s, f) =>
        runAsTenant({ spaceId: identity.spaceId, userId: f?.memberUserId ?? identity.userId }, () =>
          store.list(s, f),
        ),
      // A member's own documents are visible only to that member, so act as them.
      commit: (i) =>
        runAsTenant({ spaceId: identity.spaceId, userId: i.memberUserId ?? identity.userId }, () =>
          store.commit(i),
        ),
      remove: (i) =>
        runAsTenant({ spaceId: identity.spaceId, userId: i.memberUserId ?? identity.userId }, () =>
          store.remove(i),
        ),
      // The reference carries no member, so read a member document's history as the system.
      listRevisions: (s, d) => runAsSystem("test fixture", () => store.listRevisions(s, d)),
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
