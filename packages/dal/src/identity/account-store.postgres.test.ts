import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeAccountContract } from "../contract/account-contract.js";
import { createPostgresAccountStore } from "./account-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeAccountContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const store = createPostgresAccountStore(prisma);
    return {
      store: {
        create: (i) => inSystem(() => store.create(i)),
        get: (i) => inSystem(() => store.get(i)),
        listForUser: (i) => inSystem(() => store.listForUser(i)),
        update: (i) => inSystem(() => store.update(i)),
        remove: (i) => inSystem(() => store.remove(i)),
      },
      newUser: async () =>
        (
          await inSystem(() =>
            provisionMessagingIdentity(prisma, {
              provider: "sendblue",
              address: `+1559${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
            }),
          )
        ).userId,
    };
  },
  enabled,
);
