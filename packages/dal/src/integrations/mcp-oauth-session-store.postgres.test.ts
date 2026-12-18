import { randomUUID } from "node:crypto";
import { asSystem, createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMcpOAuthSessionContract } from "../contract/mcp-oauth-session-contract.js";
import { createPostgresMcpOAuthSessionStore } from "./mcp-oauth-session-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeMcpOAuthSessionContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const system = asSystem(prisma);
    const store = createPostgresMcpOAuthSessionStore(prisma);
    return {
      store: {
        countForActor: (a) => inSystem(() => store.countForActor(a)),
        create: (i) => inSystem(() => store.create(i)),
        find: (i) => inSystem(() => store.find(i)),
        consume: (i) => inSystem(() => store.consume(i)),
        discard: (i) => inSystem(() => store.discard(i)),
        discardForServer: (i) => inSystem(() => store.discardForServer(i)),
        sweepOlderThan: (c) => inSystem(() => store.sweepOlderThan(c)),
      },
      newActor: async () => {
        const identity = await inSystem(() =>
          provisionMessagingIdentity(prisma, {
            provider: "sendblue",
            address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
          }),
        );
        return { spaceId: identity.spaceId, userId: identity.userId };
      },
      newServer: async (actor) => {
        const row = await inSystem(() =>
          system.mcpServer.create({
            data: {
              ...actor,
              slug: `oauth-${Math.random().toString(36).slice(2, 10)}`,
              name: "OAuth fixture",
              transport: "http",
              endpoint: "https://example.invalid/mcp",
            },
          }),
        );
        return row.id;
      },
      newSessionId: () => `mobile-${randomUUID()}`,
    };
  },
  enabled,
);
