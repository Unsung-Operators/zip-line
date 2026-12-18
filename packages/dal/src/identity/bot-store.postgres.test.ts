import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeBotContract } from "../contract/bot-contract.js";
import { createPostgresBotStore } from "./bot-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeBotContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const store = createPostgresBotStore(prisma);
    return {
      store: {
        create: (i) => inSystem(() => store.create(i)),
        get: (i) => inSystem(() => store.get(i)),
        listForOwner: (i) => inSystem(() => store.listForOwner(i)),
        update: (i) => inSystem(() => store.update(i)),
      },
      newOwner: async () => {
        const identity = await inSystem(() =>
          provisionMessagingIdentity(prisma, {
            provider: "sendblue",
            address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
          }),
        );
        return { spaceId: identity.spaceId, userId: identity.userId };
      },
    };
  },
  enabled,
);
