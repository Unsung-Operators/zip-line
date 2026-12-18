import type { Db, Prisma } from "@rakazo/db";
import type {
  McpServerAssignmentRecord,
  McpServerAssignmentStore,
} from "./mcp-server-assignment-store.js";

type Row = { botId: string; serverId: string; allowAllTools: boolean; allowedTools: unknown };

const record = (row: Row): McpServerAssignmentRecord => ({
  botId: row.botId,
  serverId: row.serverId,
  allowAllTools: row.allowAllTools,
  allowedTools: Array.isArray(row.allowedTools)
    ? row.allowedTools.filter((name): name is string => typeof name === "string")
    : [],
});

/** Today's behaviour behind the interface: the `bot_mcp_servers` table. */
export function createPostgresMcpServerAssignmentStore(
  prisma: Pick<Db, "botMcpServer">,
): McpServerAssignmentStore {
  return {
    async listForBot({ spaceId, userId, botId }) {
      const rows = await prisma.botMcpServer.findMany({ where: { botId, spaceId, userId } });
      return rows.map(record);
    },
    async assign({ spaceId, userId, botId, serverId }) {
      const row = await prisma.botMcpServer.upsert({
        where: { botId_serverId_userId: { botId, serverId, userId } },
        create: { botId, serverId, userId, spaceId },
        update: {},
      });
      return record(row);
    },
    async copyToBot({ spaceId, userId, fromBotId, toBotId }) {
      const rows = await prisma.botMcpServer.findMany({
        where: { botId: fromBotId, spaceId, userId },
      });
      if (rows.length === 0) return;
      await prisma.botMcpServer.createMany({
        data: rows.map((row) => ({
          spaceId,
          userId,
          botId: toBotId,
          serverId: row.serverId,
          allowAllTools: row.allowAllTools,
          allowedTools: row.allowedTools as Prisma.InputJsonValue,
        })),
        skipDuplicates: true,
      });
    },
  };
}
