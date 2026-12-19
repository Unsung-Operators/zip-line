import { randomUUID } from "node:crypto";
import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll } from "vitest";
import { describeSpaceMembershipContract } from "../contract/space-membership-contract.js";
import { createPostgresSpaceMembershipStore } from "./space-membership-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeSpaceMembershipContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const system = asSystem(prisma);
    const provision = async () => {
      const address = `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`;
      return runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
      );
    };
    const first = await provision();
    const second = await provision();
    const space = await system.space.findUniqueOrThrow({ where: { id: first.spaceId } });
    const owner = await system.spaceMember.findFirstOrThrow({
      where: { spaceId: first.spaceId, userId: first.userId },
    });
    const store = createPostgresSpaceMembershipStore(prisma);
    // The store runs as the member would: inside their tenant context.
    const inTenant = <T>(fn: () => Promise<T>) =>
      runAsTenant({ spaceId: first.spaceId, userId: first.userId }, fn);
    return {
      store: {
        get: (ref) => inTenant(() => store.get(ref)),
        isShared: (spaceId) => inTenant(() => store.isShared(spaceId)),
        list: (spaceId) => inTenant(() => store.list(spaceId)),
        spacesOf: (userId) => inTenant(() => store.spacesOf(userId)),
      },
      space: { spaceId: first.spaceId, ownerId: first.userId, ownerRole: owner.role },
      other: { spaceId: second.spaceId, ownerId: second.userId },
      stranger: randomUUID(),
      missingSpaceId: randomUUID(),
      addMember: async (role) => {
        const now = new Date();
        const user = await provision();
        // A freshly provisioned user joins the first space's organization and space.
        await system.member.create({
          data: {
            id: randomUUID(),
            organizationId: space.organizationId,
            userId: user.userId,
            role,
            createdAt: now,
          },
        });
        // A default space already gains the member from a trigger on the organization member.
        await system.spaceMember.createMany({
          data: [
            {
              id: randomUUID(),
              spaceId: space.id,
              organizationId: space.organizationId,
              userId: user.userId,
              role,
              createdAt: now,
            },
          ],
          skipDuplicates: true,
        });
        return user.userId;
      },
    };
  },
  enabled,
);
