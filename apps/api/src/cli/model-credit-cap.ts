// Operator control: model-credit-cap.js set <email|id:user-id> <total-usd> | clear|status <email|id:user-id>
// With CREDIT_LEDGER_MODE=dal the cap lives in the DB_BACKEND credit ledger store; `id:` skips the
// email lookup, which reads the Prisma user table (not available when DB_BACKEND=dynamodb).

import { contentKeyProviderFromEnv, unwrapEnvFromKeyManager } from "@rakazo/adapters";
import type { CreditLedgerStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { createDb, modelCreditCapStatus, runAsSystem, setModelCreditCap } from "@rakazo/db";
import { loadEnv } from "../env.js";
import { creditStoresForCli } from "./credit-cli-stores.js";

const [action, address, dollars, ...extra] = process.argv.slice(2);
const validAmount = dollars !== undefined && /^(?:0|[1-9]\d{0,4})(?:\.\d{1,6})?$/.test(dollars);
const [whole = "0", fraction = ""] = (dollars ?? "").split(".");
const capMicros = validAmount ? BigInt(whole) * 1_000_000n + BigInt(fraction.padEnd(6, "0")) : null;
if (
  !address ||
  extra.length ||
  (action !== "set" && action !== "clear" && action !== "status") ||
  (action === "set" ? capMicros === null || capMicros > 10_000_000_000n : dollars !== undefined)
) {
  process.stderr.write(
    "Usage: model-credit-cap.js set <email|id:user-id> <total-usd> | clear|status <email|id:user-id>\n",
  );
  process.exit(2);
}

await unwrapEnvFromKeyManager();
const env = loadEnv();
const { prisma, pool } = createDb(env.databaseUrl, { keyProvider: contentKeyProviderFromEnv() });
try {
  await runAsSystem("manage an account's model credit cap", async () => {
    const userId = address.startsWith("id:")
      ? address.slice(3).trim()
      : await userIdOf(prisma, address);
    if (!userId) throw new Error("No single account has that id");
    const stores = await creditStoresForCli(prisma);
    const micros = action === "clear" ? null : capMicros;
    const status = stores
      ? await capOnStore(stores.ledger, userId, action, micros)
      : await legacyCap(prisma, userId, action, micros);
    const usd = (micros: bigint) => `$${(Number(micros) / 1_000_000).toFixed(6)}`;
    process.stdout.write(
      `Cap: ${status.capMicros === null ? "none" : usd(status.capMicros)}\nRecorded committed (including holds): ${usd(status.committedMicros)}\nRemaining: ${status.remainingMicros === null ? "unlimited by cap" : usd(status.remainingMicros)}\nUsage before per-user credit journaling is excluded.\n`,
    );
  });
} finally {
  await prisma.$disconnect();
  await pool.end();
}

async function userIdOf(prisma: PrismaClient, address: string) {
  const email = address.trim().toLowerCase();
  const exact = await prisma.user.findUnique({ where: { email }, select: { id: true } });
  const matches = exact
    ? [exact]
    : await prisma.user.findMany({
        where: { email: { equals: email, mode: "insensitive" } },
        select: { id: true },
        take: 2,
      });
  if (matches.length !== 1) throw new Error("No single account has that email");
  return matches[0]?.id;
}

function legacyCap(prisma: PrismaClient, userId: string, action: string, micros: bigint | null) {
  return action === "status"
    ? modelCreditCapStatus(prisma, userId)
    : setModelCreditCap(prisma, userId, micros);
}

/** The store's numbers are plain micro-dollars; the printout uses bigint like the Prisma path. */
async function capOnStore(
  ledger: CreditLedgerStore,
  userId: string,
  action: string,
  micros: bigint | null,
) {
  const status =
    action === "status"
      ? await ledger.userCapStatus(userId)
      : await ledger.setUserCap(userId, micros === null ? null : Number(micros));
  const big = (value: number | null) => (value === null ? null : BigInt(value));
  return {
    capMicros: big(status.capMicros),
    committedMicros: BigInt(status.committedMicros),
    remainingMicros: big(status.remainingMicros),
  };
}
