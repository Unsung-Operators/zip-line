import { createDb, provisionMessagingIdentity, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll } from "vitest";
import { describePageContract } from "../contract/page-contract.js";
import type { PageStore } from "./page-store.js";
import { createPostgresPageStore } from "./page-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describePageContract(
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
    const identity = await provision();
    const other = await provision();
    const store = createPostgresPageStore(prisma);
    const as =
      (spaceId: string) =>
      <T>(fn: () => Promise<T>) =>
        runAsTenant({ spaceId, userId: identity.userId }, fn);
    const scopedTo = (spaceId: string): PageStore => {
      const inTenant = as(spaceId);
      return {
        get: (s, i) => inTenant(() => store.get(s, i)),
        getVersion: (s, p, v) => inTenant(() => store.getVersion(s, p, v)),
        listVersions: (s, p) => inTenant(() => store.listVersions(s, p)),
        listReachable: (sc, o) => inTenant(() => store.listReachable(sc, o)),
        create: (i) => inTenant(() => store.create(i)),
        saveVersion: (i) => inTenant(() => store.saveVersion(i)),
        remove: (s, i) => inTenant(() => store.remove(s, i)),
      };
    };
    return {
      store: scopedTo(identity.spaceId),
      spaceId: identity.spaceId,
      // Row-level security hides the other space from this tenant, as the contract expects.
      otherSpaceId: other.spaceId,
      userId: identity.userId,
      botId: identity.botId,
    };
  },
  enabled,
);
