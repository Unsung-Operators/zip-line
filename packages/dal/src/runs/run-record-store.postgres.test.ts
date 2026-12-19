import { randomUUID } from "node:crypto";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeRunRecordContract } from "../contract/run-record-contract.js";
import { createPostgresRunLeaseStore } from "./run-lease-store.postgres.js";
import { createPostgresRunRecordStore } from "./run-record-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

describeRunRecordContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const address = `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`;
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, { provider: "sendblue", address }),
    );
    const system = asSystem(prisma);
    const thread = await system.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const task = await system.task.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        threadId: thread.id,
        prompt: "test",
        status: "running",
      },
    });
    return {
      records: createPostgresRunRecordStore(system),
      leases: createPostgresRunLeaseStore(system),
      newRun: async (overrides) => ({
        spaceId: identity.spaceId,
        runId: randomUUID(),
        botId: identity.botId,
        threadId: thread.id,
        taskId: task.id,
        userId: identity.userId,
        trigger: "user_message",
        ...overrides,
      }),
    };
  },
  enabled,
);

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});
