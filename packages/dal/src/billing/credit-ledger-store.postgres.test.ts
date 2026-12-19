import { randomUUID } from "node:crypto";
import { asSystem, createDb, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeCreditLedgerContract } from "../contract/credit-ledger-contract.js";
import { createPostgresCreditLedgerStore } from "./credit-ledger-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;
const created: string[] = [];
const createdUsers: string[] = [];

afterAll(async () => {
  if (!db) return;
  const { prisma } = db;
  await runAsSystem("remove credit ledger fixtures", () =>
    asSystem(prisma).organization.deleteMany({ where: { id: { in: created } } }),
  );
  await runAsSystem("remove credit ledger user fixtures", () =>
    asSystem(prisma).user.deleteMany({ where: { id: { in: createdUsers } } }),
  );
  await prisma.$disconnect();
  await db.pool.end();
});

describeCreditLedgerContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const inner = createPostgresCreditLedgerStore(prisma);
    // Billing moves credits across spaces, so it runs as the system.
    const system = <T>(fn: () => Promise<T>) => runAsSystem("credit ledger store contract", fn);
    return {
      store: {
        journalled: inner.journalled,
        listOrganizationsWithDueLots: (now, limit) =>
          system(() => inner.listOrganizationsWithDueLots(now, limit)),
        listDueReconciliations: (now, limit) =>
          system(() => inner.listDueReconciliations(now, limit)),
        claimReconciliation: (entry, until) =>
          system(() => inner.claimReconciliation(entry, until)),
        reserve: (input) => system(() => inner.reserve(input)),
        settle: (id, cost, options) => system(() => inner.settle(id, cost, options)),
        beginPurchaseRead: (org) => system(() => inner.beginPurchaseRead(org)),
        reconcilePurchase: (org, purchase, options) =>
          system(() => inner.reconcilePurchase(org, purchase, options)),
        finishPurchaseRead: (org, read) => system(() => inner.finishPurchaseRead(org, read)),
        addLot: (input) => system(() => inner.addLot(input)),
        expire: (org, now) => system(() => inner.expire(org, now)),
        getEntry: (id) => system(() => inner.getEntry(id)),
        listEntries: (org, options) => system(() => inner.listEntries(org, options)),
        listLots: (org) => system(() => inner.listLots(org)),
        setUserCap: (userId, cap) => system(() => inner.setUserCap(userId, cap)),
        userCapStatus: (userId) => system(() => inner.userCapStatus(userId)),
        getEntryByCall: (callId) => system(() => inner.getEntryByCall(callId)),
        lotOfSource: (org, source) => system(() => inner.lotOfSource(org, source)),
        recordReceipt: (id, usage, request) =>
          system(() => inner.recordReceipt(id, usage, request)),
        setProviderRequestId: (id, request) =>
          system(() => inner.setProviderRequestId(id, request)),
        setReconciliation: (id, update) => system(() => inner.setReconciliation(id, update)),
      },
      newUser: async () => {
        const id = randomUUID();
        createdUsers.push(id);
        await system(() =>
          prisma.user.create({
            data: { id, name: "Ledger fixture", email: `${id}@example.test` },
          }),
        );
        return id;
      },
      newOrganization: async () => {
        const id = `ledger-contract-${randomUUID()}`;
        created.push(id);
        await system(() =>
          prisma.organization.create({
            data: { id, name: "Ledger fixture", slug: id, createdAt: new Date() },
          }),
        );
        return id;
      },
      balance: async (organizationId) =>
        Number(
          (await system(() => prisma.modelCreditAccount.findUnique({ where: { organizationId } })))
            ?.balanceMicros ?? 0,
        ),
      reserveLotLimit: null,
    };
  },
  enabled,
);
