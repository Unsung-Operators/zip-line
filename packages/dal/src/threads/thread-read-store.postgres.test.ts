import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll } from "vitest";
import { describeThreadReadContract } from "../contract/thread-read-contract.js";
import { createPostgresThreadReadStore } from "./thread-read-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeThreadReadContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const address = `+1559${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`;
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
    );
    const system = asSystem(prisma);
    const thread = await system.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const setLatestSeq = async (seq: number) => {
      await system.thread.update({ where: { id: thread.id }, data: { nextMessageSeq: seq + 1 } });
    };
    await setLatestSeq(5);
    const reader = { spaceId: identity.spaceId, threadId: thread.id, userId: identity.userId };
    // The store runs as the member would: inside their tenant context.
    const store = createPostgresThreadReadStore(prisma);
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: reader.spaceId, userId: reader.userId }, fn);
    return {
      store: {
        get: (r) => inTenant(() => store.get(r)),
        markRead: (r, o) => inTenant(() => store.markRead(r, o)),
        setUnread: (r, u) => inTenant(() => store.setUnread(r, u)),
        setSnooze: (r, u) => inTenant(() => store.setSnooze(r, u)),
        membersSnoozing: (t, ids) => inTenant(() => store.membersSnoozing(t, ids)),
      },
      reader,
      setLatestSeq,
      missingThread: { ...reader, threadId: randomUUID() },
    };
  },
  enabled,
);
