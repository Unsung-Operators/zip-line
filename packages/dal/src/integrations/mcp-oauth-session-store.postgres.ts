import type { Db } from "@rakazo/db";
import type { McpOAuthSessionStore } from "./mcp-oauth-session-store.js";

/** Today's behaviour behind the interface: the `mcp_oauth_sessions` table. */
export function createPostgresMcpOAuthSessionStore(
  prisma: Pick<Db, "mcpOAuthSession">,
): McpOAuthSessionStore {
  return {
    countForActor: ({ spaceId, userId }) =>
      prisma.mcpOAuthSession.count({ where: { spaceId, userId } }),
    async create(input) {
      await prisma.mcpOAuthSession.create({
        data: {
          id: input.id,
          serverId: input.serverId,
          spaceId: input.spaceId,
          userId: input.userId,
          endpoint: input.endpoint,
          redirectUri: input.redirectUri,
          oauthCiphertext: input.oauthCiphertext,
          botId: input.botId ?? null,
          ...(input.createdAt ? { createdAt: input.createdAt } : {}),
        },
      });
    },
    async find({ id, spaceId, userId, notBefore }) {
      const row = await prisma.mcpOAuthSession.findFirst({
        where: { id, spaceId, userId, createdAt: { gte: notBefore } },
      });
      return row ?? undefined;
    },
    async consume({ id, spaceId, userId }) {
      const result = await prisma.mcpOAuthSession.deleteMany({ where: { id, spaceId, userId } });
      return result.count === 1;
    },
    async discard({ id, spaceId, userId }) {
      await prisma.mcpOAuthSession.deleteMany({ where: { id, spaceId, userId } });
    },
    async discardForServer({ serverId, spaceId, userId }) {
      await prisma.mcpOAuthSession.deleteMany({ where: { serverId, spaceId, userId } });
    },
    async sweepOlderThan(cutoff) {
      await prisma.mcpOAuthSession.deleteMany({ where: { createdAt: { lt: cutoff } } });
    },
  };
}
