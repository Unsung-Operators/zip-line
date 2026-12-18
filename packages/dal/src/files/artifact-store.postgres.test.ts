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
    // Row-level security shows a member's private files only to that member, so a call acts as
    // the member it is about: the viewer when listing, the owner when creating.
    const as = <T>(spaceId: string, userId: string, fn: () => Promise<T>) =>
      runAsTenant({ spaceId, userId }, fn);
    const scopedTo = (spaceId: string): ArtifactStore => ({
      get: (s, i) => as(spaceId, identity.userId, () => store.get(s, i)),
      getMany: (s, ids) => as(spaceId, identity.userId, () => store.getMany(s, ids)),
      listForBot: (s, b, f) => as(spaceId, f.viewerUserId, () => store.listForBot(s, b, f)),
      listFamily: (s, i, f) => as(spaceId, f.viewerUserId, () => store.listFamily(s, i, f)),
      create: (i) => as(spaceId, i.memberUserId ?? identity.userId, () => store.create(i)),
      remove: (s, i) => as(spaceId, identity.userId, () => store.remove(s, i)),
    });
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
