import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll } from "vitest";
import { describeScratchpadContract } from "../contract/scratchpad-contract.js";
import type { ScratchpadStore } from "./scratchpad-store.js";
import { createPostgresScratchpadStore } from "./scratchpad-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeScratchpadContract(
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
    const system = asSystem(prisma);
    const secondBot = await system.bot.findFirstOrThrow({
      where: { spaceId: other.spaceId, id: other.botId },
    });
    const store = createPostgresScratchpadStore(prisma);
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: identity.spaceId, userId: identity.userId }, fn);
    const scoped: ScratchpadStore = {
      list: (s, o) => inTenant(() => store.list(s, o)),
      count: (s, st) => inTenant(() => store.count(s, st)),
      get: (s, i) => inTenant(() => store.get(s, i)),
      create: (s, i) => inTenant(() => store.create(s, i)),
      update: (s, i, p) => inTenant(() => store.update(s, i, p)),
      remove: (s, i) => inTenant(() => store.remove(s, i)),
    };
    return {
      store: scoped,
      shared: { spaceId: identity.spaceId, botId: identity.botId, memberUserId: null },
      member: { spaceId: identity.spaceId, botId: identity.botId, memberUserId: identity.userId },
      // The other bot lives in another space, so as this tenant it is also a foreign bot id.
      otherBot: { spaceId: identity.spaceId, botId: secondBot.id, memberUserId: null },
      otherSpace: { spaceId: other.spaceId, botId: identity.botId, memberUserId: null },
      userId: identity.userId,
    };
  },
  enabled,
);
