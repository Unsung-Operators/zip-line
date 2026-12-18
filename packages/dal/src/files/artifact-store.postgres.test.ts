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
      (spaceId: string, userId = identity.userId) =>
      <T>(fn: () => Promise<T>) =>
        runAsTenant({ spaceId, userId }, fn);
    const scopedTo = (spaceId: string): ArtifactStore => {
      const inTenant = as(spaceId);
      return {
        get: (s, i) => inTenant(() => store.get(s, i)),
        getMany: (s, ids) => inTenant(() => store.getMany(s, ids)),
        // Row-level security hides private files from everyone but their member, so a read for
        // another viewer has to run as that viewer.
        listForBot: (s, b, f) => as(spaceId, f.viewerUserId)(() => store.listForBot(s, b, f)),
        listFamily: (s, i, f) => as(spaceId, f.viewerUserId)(() => store.listFamily(s, i, f)),
        // Row-level security only lets a member write their own private files, so a file that
        // belongs to someone else is a fixture and goes in as the system.
        create: (i) =>
          i.memberUserId && i.memberUserId !== identity.userId
            ? runAsSystem("test fixture", () => store.create(i))
            : inTenant(() => store.create(i)),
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
