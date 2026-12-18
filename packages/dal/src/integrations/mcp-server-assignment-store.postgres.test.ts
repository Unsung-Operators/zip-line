import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMcpServerAssignmentContract } from "../contract/mcp-server-assignment-contract.js";
import { createPostgresMcpServerAssignmentStore } from "./mcp-server-assignment-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeMcpServerAssignmentContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const system = asSystem(prisma);
    const store = createPostgresMcpServerAssignmentStore(prisma);
    return {
      store: {
        listForBot: (i) => inSystem(() => store.listForBot(i)),
        assign: (i) => inSystem(() => store.assign(i)),
        copyToBot: (i) => inSystem(() => store.copyToBot(i)),
      },
      newOwner: async () => {
        const identity = await inSystem(() =>
          provisionMessagingIdentity(prisma, {
            provider: "sendblue",
            address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
          }),
        );
        return { spaceId: identity.spaceId, userId: identity.userId };
      },
      newBot: async (owner) =>
        (
          await inSystem(() =>
            system.bot.create({ data: { ...owner, name: "Assignment fixture", color: "blue" } }),
          )
        ).id,
      newServer: async (owner) =>
        (
          await inSystem(() =>
            system.mcpServer.create({
              data: {
                ...owner,
                slug: `assign-${Math.random().toString(36).slice(2, 10)}`,
                name: "Assignment fixture",
                transport: "http",
                endpoint: "https://example.invalid/mcp",
              },
            }),
          )
        ).id,
      limitTools: async (owner, botId, serverId, tools) => {
        await inSystem(() =>
          system.botMcpServer.updateMany({
            where: { ...owner, botId, serverId },
            data: { allowAllTools: false, allowedTools: tools },
          }),
        );
      },
    };
  },
  enabled,
);
