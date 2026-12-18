import type { Db } from "@rakazo/db";
import type { McpServerHealthStore } from "./mcp-server-health-store.js";
import { normalizeHealthUpdate } from "./mcp-server-health-store.js";

/** Today's behaviour behind the interface: the health columns of `mcp_servers`. */
export function createPostgresMcpServerHealthStore(
  prisma: Pick<Db, "mcpServer">,
): McpServerHealthStore {
  return {
    async record(serverId, update, options) {
      const observedAt = options?.observedAt;
      const where = {
        id: serverId,
        ...(options?.revision === undefined ? {} : { revision: options.revision }),
      };
      const row = normalizeHealthUpdate(update);
      // updateMany so a server deleted mid-probe is a silent no-op. `revision` stays put.
      const result = await prisma.mcpServer.updateMany({
        where: observedAt
          ? {
              AND: [
                where,
                { OR: [{ healthCheckedAt: null }, { healthCheckedAt: { lte: observedAt } }] },
              ],
            }
          : where,
        data: {
          healthStatus: row.status,
          healthMessage: row.message,
          healthToolCount: row.toolCount,
          healthCheckedAt: observedAt ?? new Date(),
        },
      });
      return result.count > 0;
    },
    async get(serverId) {
      const row = await prisma.mcpServer.findUnique({
        where: { id: serverId },
        select: {
          id: true,
          revision: true,
          healthStatus: true,
          healthMessage: true,
          healthToolCount: true,
          healthCheckedAt: true,
        },
      });
      if (!row) return undefined;
      return {
        serverId: row.id,
        revision: row.revision,
        status: row.healthStatus,
        message: row.healthMessage,
        toolCount: row.healthToolCount,
        checkedAt: row.healthCheckedAt,
      };
    },
  };
}
