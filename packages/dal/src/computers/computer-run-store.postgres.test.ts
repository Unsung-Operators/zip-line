import { randomUUID } from "node:crypto";
import { asSystem, createDb } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeComputerRunContract } from "../contract/computer-run-contract.js";
import { createPostgresComputerRunStore } from "./computer-run-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const stamp = randomUUID();
let counter = 0;

describeComputerRunContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const system = asSystem(db.prisma);
    return {
      store: createPostgresComputerRunStore(system),
      newComputer: async (overrides) => {
        counter += 1;
        const id = `${stamp}-${counter}`;
        await system.user.create({
          data: { id, name: "Run Owner", email: `${id}@example.test`, emailVerified: false },
        });
        await system.organization.create({
          data: { id, name: "Runs", slug: id, createdAt: new Date() },
        });
        await system.space.create({ data: { id, organizationId: id, name: "Runs" } });
        const kind = overrides?.kind ?? "fake";
        await system.computer.create({
          data: { id, spaceId: id, userId: id, scopeKey: id, homeKey: id, kind },
        });
        return { id, spaceId: id, userId: id, kind, providerRef: "ref" };
      },
      setComputer: async (id, state) => {
        if (state === "deleted") {
          await system.computer.delete({ where: { id } });
          return;
        }
        await system.computer.update({ where: { id }, data: state });
      },
    };
  },
  enabled,
);

afterAll(async () => {
  if (!db) return;
  const system = asSystem(db.prisma);
  await system.computerRun.deleteMany({ where: { computerId: { startsWith: stamp } } });
  await system.organization.deleteMany({ where: { id: { startsWith: stamp } } });
  await system.user.deleteMany({ where: { id: { startsWith: stamp } } });
  await db.prisma.$disconnect();
  await db.pool.end();
});
