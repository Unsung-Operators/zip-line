import { randomUUID } from "node:crypto";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeComputerLeaseContract } from "../contract/computer-lease-contract.js";
import { createPostgresComputerLeaseStore } from "./computer-lease-store.postgres.js";
import { createPostgresComputerStore } from "./computer-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const stamp = randomUUID();
let counter = 0;

describeComputerLeaseContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    const computers = createPostgresComputerStore(system);
    return {
      store: createPostgresComputerLeaseStore(system),
      newComputerId: async () => {
        counter += 1;
        const id = `${stamp}-${counter}`;
        await system.user.create({
          data: { id, name: "Lease Owner", email: `${id}@example.test`, emailVerified: false },
        });
        await system.organization.create({
          data: { id, name: "Leases", slug: id, createdAt: new Date() },
        });
        await system.space.create({ data: { id, organizationId: id, name: "Leases" } });
        const computer = await computers.ensure({
          spaceId: id,
          userId: id,
          scope: "dedicated",
          scopeKey: `bot:${id}`,
          homeKey: `home-${id}`,
          kind: "fake",
        });
        return computer.id;
      },
    };
  },
  enabled,
);

afterAll(async () => {
  if (!db) return;
  const system = asSystem(db.prisma);
  await system.space.deleteMany({ where: { id: { startsWith: stamp } } });
  await system.organization.deleteMany({ where: { id: { startsWith: stamp } } });
  await system.user.deleteMany({ where: { id: { startsWith: stamp } } });
  await db.prisma.$disconnect();
  await db.pool.end();
});
