import { createDb, provisionMessagingIdentity, runAsSystem, runAsTenant } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeArtifactContract } from "../contract/artifact-contract.js";
import type { ArtifactStore } from "./artifact-store.js";
import { createPostgresArtifactStore } from "./artifact-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeArtifactContract(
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
    const store = createPostgresArtifactStore(prisma);
    const as =
      (spaceId: string) =>
      <T>(fn: () => Promise<T>) =>
        runAsTenant({ spaceId, userId: identity.userId }, fn);
    const scopedTo = (spaceId: string): ArtifactStore => {
      const inTenant = as(spaceId);
      return {
        get: (s, i) => inTenant(() => store.get(s, i)),
        getMany: (s, ids) => inTenant(() => store.getMany(s, ids)),
        listForBot: (s, b, f) => inTenant(() => store.listForBot(s, b, f)),
        listFamily: (s, i, f) => inTenant(() => store.listFamily(s, i, f)),
        // Seeds other members' private files, which the tenant policy would refuse to insert.
        create: (i) => runAsSystem("test fixture", () => store.create(i)),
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
