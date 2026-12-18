import { createDb, provisionMessagingIdentity, runAsSystem } from "@rakazo/db";
import { afterAll } from "vitest";
import { describeApprovalRuleContract } from "../contract/approval-rule-contract.js";
import { createPostgresApprovalRuleStore } from "./approval-rule-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeApprovalRuleContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const provision = () =>
      runAsSystem("test fixture", () =>
        provisionMessagingIdentity(prisma, {
          provider: "sendblue",
          address: `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
        }),
      );
    const a = await provision();
    const b = await provision();
    return {
      store: createPostgresApprovalRuleStore(prisma),
      account: { kind: "account", userId: a.userId },
      space: { kind: "space", spaceId: a.spaceId, userId: a.userId },
      otherMember: { kind: "space", spaceId: a.spaceId, userId: b.userId },
      otherSpace: { kind: "space", spaceId: b.spaceId, userId: a.userId },
    };
  },
  enabled,
);
