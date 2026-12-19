import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeRoutineContract } from "../contract/routine-contract.js";
import { createPostgresRoutineStore } from "./routine-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeRoutineContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const provision = () =>
      runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, {
          provider: "sendblue",
          address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
        }),
      );
    const a = await provision();
    const b = await provision();
    return {
      store: createPostgresRoutineStore(prisma),
      startRun: async ({ spaceId, routineId, status }) => {
        await runAsSystem("test fixture", async () => {
          const task = await prisma.task.create({
            data: {
              spaceId: a.spaceId,
              botId: a.botId,
              threadId: a.threadId,
              userId: a.userId,
              prompt: "p",
              status: "queued",
            },
          });
          await prisma.run.create({
            data: {
              spaceId,
              botId: a.botId,
              threadId: a.threadId,
              taskId: task.id,
              userId: a.userId,
              status,
              trigger: "created",
              routineId,
            },
          });
        });
      },
      pauseSpace: async (space: string) => {
        await runAsSystem("test fixture", () =>
          prisma.space.update({ where: { id: space }, data: { pausedAt: new Date() } }),
        );
      },
      spaceId: a.spaceId,
      botId: a.botId,
      userId: a.userId,
      otherSpaceId: b.spaceId,
      otherBotId: b.botId,
      otherUserId: b.userId,
    };
  },
  enabled,
);
