import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMcpServerContract } from "../contract/mcp-server-contract.js";
import { createPostgresMcpServerStore } from "./mcp-server-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

const inSystem = <T>(fn: () => Promise<T>) => runAsSystem("test fixture", fn);

describeMcpServerContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const store = createPostgresMcpServerStore(prisma);
    return {
      store: {
        create: (i) => inSystem(() => store.create(i)),
        get: (i) => inSystem(() => store.get(i)),
        listByIds: (i) => inSystem(() => store.listByIds(i)),
        listForOwner: (i) => inSystem(() => store.listForOwner(i)),
        update: (i) => inSystem(() => store.update(i)),
      },
      newOwner: async () => {
        const identity = await inSystem(() =>
          provisionMessagingIdentity(prisma, {
            provider: "sendblue",
            address: `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
          }),
        );
        return { spaceId: identity.spaceId, userId: identity.userId };
      },
      // `mcp_servers.secretId` is a foreign key, so the secret has to exist.
      newSecretId: async (owner) =>
        (
          await inSystem(() =>
            prisma.secret.create({
              data: { userId: owner.userId, spaceId: owner.spaceId, kind: "mcp", ciphertext: "x" },
              select: { id: true },
            }),
          )
        ).id,
    };
  },
  enabled,
);
