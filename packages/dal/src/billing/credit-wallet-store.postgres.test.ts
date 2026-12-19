import { randomUUID } from "node:crypto";
import { asSystem, createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeCreditWalletContract } from "../contract/credit-wallet-contract.js";
import { createPostgresCreditWalletStore } from "./credit-wallet-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const created: string[] = [];

afterAll(async () => {
  if (!db) return;
  const { prisma } = db;
  await runAsSystem("remove credit wallet fixtures", () =>
    asSystem(prisma).organization.deleteMany({ where: { id: { in: created } } }),
  );
  await prisma.$disconnect();
  await db.pool.end();
});

describeCreditWalletContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const inner = createPostgresCreditWalletStore(prisma);
    // Billing reads and writes the wallet across spaces, so it runs as the system.
    const system = <T>(fn: () => Promise<T>) => runAsSystem("credit wallet store contract", fn);
    return {
      store: {
        ensure: (org) => system(() => inner.ensure(org)),
        get: (org) => system(() => inner.get(org)),
        chooseFunding: (org, funding) => system(() => inner.chooseFunding(org, funding)),
        markCheckoutPending: (org) => system(() => inner.markCheckoutPending(org)),
        activateFunded: (org, options) => system(() => inner.activateFunded(org, options)),
        claimGrantSpent: (org) => system(() => inner.claimGrantSpent(org)),
      },
      newOrganization: async () => {
        const id = `wallet-contract-${randomUUID()}`;
        created.push(id);
        await system(() =>
          prisma.organization.create({
            data: { id, name: "Wallet fixture", slug: id, createdAt: new Date() },
          }),
        );
        return id;
      },
      seedBalance: async (organizationId, micros) => {
        await system(() =>
          prisma.modelCreditAccount.upsert({
            where: { organizationId },
            create: { organizationId, balanceMicros: BigInt(micros) },
            update: { balanceMicros: BigInt(micros) },
          }),
        );
      },
    };
  },
  enabled,
);
