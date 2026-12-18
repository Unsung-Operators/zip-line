import type { Db } from "@rakazo/db";
import type { CreditFundingMode, CreditWallet, CreditWalletStore } from "./credit-wallet-store.js";

type Row = {
  organizationId: string;
  mode: string | null;
  balanceMicros: bigint;
  pendingCreditCheckout: boolean;
  byokFreeUntil: Date | null;
  grantSpentAt: Date | null;
};

function toWallet(row: Row): CreditWallet {
  return {
    organizationId: row.organizationId,
    mode: row.mode === "byok" || row.mode === "credits" ? row.mode : null,
    balanceMicros: Number(row.balanceMicros),
    pendingCreditCheckout: row.pendingCreditCheckout,
    byokFreeUntil: row.byokFreeUntil,
    grantSpentAt: row.grantSpentAt,
  };
}

/** Today's behaviour behind the interface: the `model_credit_accounts` row. */
export function createPostgresCreditWalletStore(prisma: Db): CreditWalletStore {
  async function ensure(organizationId: string): Promise<CreditWallet> {
    // An insert that skips a duplicate cannot race the way an empty-update upsert can.
    await prisma.modelCreditAccount.createMany({
      data: [{ organizationId }],
      skipDuplicates: true,
    });
    return toWallet(
      await prisma.modelCreditAccount.findUniqueOrThrow({ where: { organizationId } }),
    );
  }

  return {
    ensure,
    async get(organizationId) {
      const row = await prisma.modelCreditAccount.findUnique({ where: { organizationId } });
      return row ? toWallet(row) : null;
    },
    async chooseFunding(organizationId, funding: CreditFundingMode) {
      const account = await ensure(organizationId);
      const row = await prisma.modelCreditAccount.update({
        where: { organizationId },
        data: {
          mode: funding === "byok" ? "byok" : account.balanceMicros > 0 ? "credits" : null,
          pendingCreditCheckout: false,
        },
      });
      return toWallet(row);
    },
    async markCheckoutPending(organizationId) {
      await ensure(organizationId);
      await prisma.modelCreditAccount.update({
        where: { organizationId },
        data: { pendingCreditCheckout: true },
      });
    },
    async activateFunded(organizationId, { afterPurchase }) {
      const funded = { organizationId, balanceMicros: { gt: 0n } };
      const data = { mode: "credits", pendingCreditCheckout: false };
      const first = await prisma.modelCreditAccount.updateMany({
        where: { ...funded, mode: null },
        data,
      });
      if (afterPurchase)
        await prisma.modelCreditAccount.updateMany({
          where: { ...funded, pendingCreditCheckout: true },
          data,
        });
      return { firstActivation: first.count > 0 };
    },
  };
}
