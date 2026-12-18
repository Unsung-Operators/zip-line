import type { Db, Prisma } from "@rakazo/db";
import type { McpServerRecord, McpServerStore } from "./mcp-server-store.js";

type Row = Omit<McpServerRecord, "spaceId" | "userId"> & {
  spaceId: string | null;
  userId: string | null;
};

// A row with no member (an organization's) is never reached through a member's key.
const record = (row: Row): McpServerRecord => ({
  id: row.id,
  spaceId: row.spaceId as string,
  userId: row.userId as string,
  organizationId: row.organizationId,
  slug: row.slug,
  name: row.name,
  description: row.description,
  transport: row.transport,
  endpoint: row.endpoint,
  command: row.command,
  args: row.args,
  hasArgs: row.hasArgs,
  env: row.env,
  files: row.files,
  headers: row.headers,
  secretId: row.secretId,
  accountOfId: row.accountOfId,
  installId: row.installId,
  enabled: row.enabled,
  verbatimResults: row.verbatimResults,
  allSpaces: row.allSpaces,
  allBots: row.allBots,
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const json = (value: unknown) => value as Prisma.InputJsonValue;

function errorCode(error: unknown): string | undefined {
  return (error as { code?: string }).code;
}

/** Today's behaviour behind the interface: the `mcp_servers` table. */
export function createPostgresMcpServerStore(prisma: Pick<Db, "mcpServer">): McpServerStore {
  return {
    async create(input) {
      const { args, env, files, headers, ...rest } = input;
      try {
        const row = await prisma.mcpServer.create({
          data: {
            ...rest,
            ...(args === undefined ? {} : { args: json(args) }),
            ...(env === undefined ? {} : { env: json(env) }),
            ...(files === undefined ? {} : { files: json(files) }),
            ...(headers === undefined ? {} : { headers: json(headers) }),
          },
        });
        return record(row);
      } catch (error) {
        if (errorCode(error) === "P2002") return null;
        throw error;
      }
    },
    async get({ spaceId, userId, id }) {
      const row = await prisma.mcpServer.findFirst({ where: { id, spaceId, userId } });
      return row ? record(row) : null;
    },
    async listByIds({ spaceId, userId, ids }) {
      if (ids.length === 0) return [];
      const rows = await prisma.mcpServer.findMany({
        where: { spaceId, userId, id: { in: [...ids] } },
      });
      return rows.map(record);
    },
    async listForOwner({ spaceId, userId }) {
      const rows = await prisma.mcpServer.findMany({
        where: { spaceId, userId },
        orderBy: { id: "asc" },
      });
      return rows.map(record);
    },
    async update({ spaceId, userId, id, changes, expectedRevision }) {
      const { args, env, files, headers, ...rest } = changes;
      try {
        const row = await prisma.mcpServer.update({
          where: {
            id,
            spaceId,
            userId,
            ...(expectedRevision === undefined ? {} : { revision: expectedRevision }),
          },
          data: {
            ...rest,
            ...(args === undefined ? {} : { args: json(args) }),
            ...(env === undefined ? {} : { env: json(env) }),
            ...(files === undefined ? {} : { files: json(files) }),
            ...(headers === undefined ? {} : { headers: json(headers) }),
            revision: { increment: 1 },
          },
        });
        return record(row);
      } catch (error) {
        if (errorCode(error) === "P2025") return null;
        throw error;
      }
    },
  };
}
