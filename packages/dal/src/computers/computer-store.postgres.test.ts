import { randomUUID } from "node:crypto";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeComputerContract } from "../contract/computer-contract.js";
import { createPostgresComputerStore } from "./computer-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const stamp = randomUUID();
let counter = 0;

describeComputerContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    return {
      store: createPostgresComputerStore(system),
      newComputer: async (overrides) => {
        counter += 1;
        const id = `${stamp}-${counter}`;
        await system.user.create({
          data: { id, name: "Computer Owner", email: `${id}@example.test`, emailVerified: false },
        });
        await system.organization.create({
          data: { id, name: "Computers", slug: id, createdAt: new Date() },
        });
        await system.space.create({ data: { id, organizationId: id, name: "Computers" } });
        return {
          spaceId: id,
          userId: id,
          scope: "dedicated",
          scopeKey: `bot:${id}`,
          homeKey: `home-${id}`,
          kind: "fake",
          ...overrides,
        };
      },
    };
  },
  enabled,
);

afterAll(async () => {
  if (!db) return;
  const system = asSystem(db.prisma);
  await system.organization.deleteMany({ where: { id: { startsWith: stamp } } });
  await system.user.deleteMany({ where: { id: { startsWith: stamp } } });
  await db.prisma.$disconnect();
  await db.pool.end();
});
