import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMessageContract } from "../contract/message-contract.js";
import type { MessageStore } from "./message-store.js";
import { createPostgresMessageStore } from "./message-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeMessageContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const provision = () =>
      runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, {
          provider: "sendblue",
          address: `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
        }),
      );
    const system = asSystem(prisma);
    const identity = await provision();
    const thread = await system.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    // A second chat in the same space: a sub-thread of the first.
    const other = await system.thread.create({
      data: { spaceId: identity.spaceId, userId: identity.userId, parentThreadId: thread.id },
    });
    const store = createPostgresMessageStore(prisma);
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: identity.spaceId, userId: identity.userId }, fn);
    const scoped: MessageStore = {
      append: (t, i) => inTenant(() => store.append(t, i)),
      get: (t, i) => inTenant(() => store.get(t, i)),
      getMany: (t, i) => inTenant(() => store.getMany(t, i)),
      findByClientNonce: (t, n) => inTenant(() => store.findByClientNonce(t, n)),
      listBefore: (t, o) => inTenant(() => store.listBefore(t, o)),
      setBlocks: (t, i, b) => inTenant(() => store.setBlocks(t, i, b)),
      listPinned: (t, l) => inTenant(() => store.listPinned(t, l)),
      setPinned: (t, i, p, r) => inTenant(() => store.setPinned(t, i, p, r)),
    };
    return {
      store: scoped,
      thread: { threadId: thread.id },
      otherThread: { threadId: other.id },
      missingThread: { threadId: randomUUID() },
    };
  },
  enabled,
);
