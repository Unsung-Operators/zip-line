import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMcpServerHealthContract } from "../contract/mcp-server-health-contract.js";
import { createPostgresMcpServerHealthStore } from "./mcp-server-health-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeMcpServerHealthContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "sendblue",
        address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
      }),
    );
    const system = asSystem(prisma);
    const store = createPostgresMcpServerHealthStore(prisma);
    const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);
    return {
      store: {
        record: (s, u, o) => inSystem(() => store.record(s, u, o)),
        get: (s) => inSystem(() => store.get(s)),
      },
      newServer: async () => {
        const row = await inSystem(() =>
          system.mcpServer.create({
            data: {
              spaceId: identity.spaceId,
              userId: identity.userId,
              slug: `health-${Math.random().toString(36).slice(2, 10)}`,
              name: "Health fixture",
              transport: "http",
              endpoint: "https://example.invalid/mcp",
            },
          }),
        );
        return row.id;
      },
      missingId: "mcp-server-that-does-not-exist",
    };
  },
  enabled,
);
