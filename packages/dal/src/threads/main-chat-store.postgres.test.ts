import { randomUUID } from "node:crypto";
import { asSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMainChatContract } from "../contract/main-chat-contract.js";
import {
  closePostgresHandle,
  createPostgresThreadWorld,
  postgresHandle,
} from "../contract/postgres-thread-world.js";
import { createPostgresMainChatStore } from "./main-chat-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);

afterAll(closePostgresHandle);

describeMainChatContract(
  "postgres",
  async () => {
    const handle = postgresHandle(databaseUrl!);
    const world = await createPostgresThreadWorld(handle);
    const system = asSystem(handle.prisma);
    return {
      spaceId: world.spaceId,
      ada: world.ada,
      bea: world.bea,
      store: createPostgresMainChatStore(system),
      async newBot(name) {
        const bot = await system.bot.create({
          data: { spaceId: world.spaceId, userId: world.ada, name, color: "blue" },
        });
        return bot.id;
      },
      async newGroup(name, botIds) {
        const group = await system.chatGroup.create({
          data: { spaceId: world.spaceId, userId: world.ada, name },
        });
        const base = Date.now();
        await system.chatGroupMember.createMany({
          data: botIds.map((botId, index) => ({
            id: randomUUID(),
            groupId: group.id,
            botId,
            createdAt: new Date(base + index),
          })),
        });
        return group.id;
      },
      cleanup: () => world.cleanup(),
    };
  },
  enabled,
);
