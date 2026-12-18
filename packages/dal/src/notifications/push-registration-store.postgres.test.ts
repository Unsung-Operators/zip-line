import { randomUUID } from "node:crypto";
import { createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describePushRegistrationContract } from "../contract/push-registration-contract.js";
import { createPostgresPushRegistrationStore } from "./push-registration-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const created: string[] = [];

afterAll(async () => {
  if (!db) return;
  const { prisma } = db;
  await runAsSystem("remove push registration fixtures", () =>
    prisma.user.deleteMany({ where: { id: { in: created } } }),
  );
  await prisma.$disconnect();
  await db.pool.end();
});

describePushRegistrationContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
    return {
      store: createPostgresPushRegistrationStore(prisma),
      newUser: async () => {
        const userId = `push-contract-${randomUUID()}`;
        created.push(userId);
        await inSystem(() =>
          prisma.user.create({
            data: { id: userId, name: "Fixture", email: `${userId}@example.invalid` },
          }),
        );
        return {
          userId,
          newSession: async () => {
            const sessionId = `${userId}-session-${randomUUID()}`;
            await inSystem(() =>
              prisma.session.create({
                data: {
                  id: sessionId,
                  token: sessionId,
                  userId,
                  expiresAt: new Date(Date.now() + 3600_000),
                },
              }),
            );
            return sessionId;
          },
        };
      },
      endSession: async (user, sessionId) => {
        await inSystem(() =>
          prisma.session.update({
            where: { id: sessionId },
            data: { expiresAt: new Date(Date.now() - 1000) },
          }),
        );
        void user;
      },
    };
  },
  enabled,
);
