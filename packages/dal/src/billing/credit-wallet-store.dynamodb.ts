import type { DynamoHandle } from "../dynamodb/client.js";
import { SELF_SORT_KEY, systemKey } from "../dynamodb/keys.js";
import type { CreditFundingMode, CreditWallet, CreditWalletStore } from "./credit-wallet-store.js";

/**
 * Key design. A wallet belongs to an organization, not to a space, so its one item is
 * `pk = SYS#CreditWallet#<organizationId>`, `sk = #`, with `mode` (absent for no funding),
 * `balanceMicros`, `pendingCreditCheckout`, `byokFreeUntil` and `grantSpentAt` (epoch ms, absent
 * when unset) and `v`, bumped by every write.
 *
 * Every access is one GetItem or one UpdateItem on that key. The Postgres rules that read the
 * balance and then write ("credits need a balance") are conditions on the same item here, so a
 * balance moving between the read and the write cannot slip through: a choice made on a stale
 * balance is conditional on the balance read and tried again. Nothing is queried or scanned.
 */
const ENTITY = "CreditWallet";
const ATTEMPTS = 6;

const NAMES = {
  "#entity": "entity",
  "#v": "v",
  "#mode": "mode",
  "#pending": "pendingCreditCheckout",
  "#balance": "balanceMicros",
} as const;

type Item = Record<string, unknown>;

const keyOf = (organizationId: string) => ({
  pk: systemKey(ENTITY, organizationId),
  sk: SELF_SORT_KEY,
});

const conditionFailed = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";

const when = (value: unknown) => (typeof value === "number" ? new Date(value) : null);

function toWallet(organizationId: string, item: Item): CreditWallet {
  return {
    organizationId,
    mode: item.mode === "byok" || item.mode === "credits" ? item.mode : null,
    balanceMicros: typeof item.balanceMicros === "number" ? item.balanceMicros : 0,
    pendingCreditCheckout: item.pendingCreditCheckout === true,
    byokFreeUntil: when(item.byokFreeUntil),
    grantSpentAt: when(item.grantSpentAt),
  };
}

export function createDynamoCreditWalletStore(handle: DynamoHandle): CreditWalletStore {
  async function read(organizationId: string): Promise<Item | undefined> {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new GetCommand({ TableName: handle.table, Key: keyOf(organizationId), ConsistentRead: true }),
    );
    return result.Item;
  }

  /** One conditional UpdateItem; false when its condition did not hold. */
  async function update(
    organizationId: string,
    expression: string,
    condition: string,
    values: Item = {},
  ): Promise<boolean> {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: keyOf(organizationId),
          UpdateExpression: `${expression}, #entity = :entity ADD #v :one`,
          ConditionExpression: condition,
          ExpressionAttributeNames: Object.fromEntries(
            Object.entries(NAMES).filter(
              ([alias]) =>
                alias === "#entity" ||
                alias === "#v" ||
                `${expression} ${condition}`.includes(alias),
            ),
          ),
          ExpressionAttributeValues: { ":entity": ENTITY, ":one": 1, ...values },
        }),
      );
      return true;
    } catch (error) {
      if (conditionFailed(error)) return false;
      throw error;
    }
  }

  async function ensure(organizationId: string): Promise<CreditWallet> {
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: {
            ...keyOf(organizationId),
            entity: ENTITY,
            balanceMicros: 0,
            pendingCreditCheckout: false,
            createdAt: Date.now(),
            v: 1,
          },
          ConditionExpression: "attribute_not_exists(pk)",
        }),
      );
    } catch (error) {
      if (!conditionFailed(error)) throw error;
    }
    const item = await read(organizationId);
    if (!item) throw new Error(`Credit wallet ${organizationId} is missing after ensure.`);
    return toWallet(organizationId, item);
  }

  return {
    ensure,
    async get(organizationId) {
      const item = await read(organizationId);
      return item ? toWallet(organizationId, item) : null;
    },
    async chooseFunding(organizationId, funding: CreditFundingMode) {
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const wallet = await ensure(organizationId);
        const [expression, condition, values]: [string, string, Item] =
          funding === "byok"
            ? [
                "SET #mode = :mode, #pending = :no",
                "attribute_exists(pk)",
                { ":mode": "byok", ":no": false },
              ]
            : wallet.balanceMicros > 0
              ? [
                  "SET #mode = :mode, #pending = :no",
                  "#balance = :balance",
                  { ":mode": "credits", ":no": false, ":balance": wallet.balanceMicros },
                ]
              : [
                  "REMOVE #mode SET #pending = :no",
                  "#balance = :balance",
                  { ":no": false, ":balance": wallet.balanceMicros },
                ];
        if (await update(organizationId, expression, condition, values)) {
          return toWallet(organizationId, (await read(organizationId)) ?? {});
        }
      }
      throw new Error(`Credit funding for ${organizationId} kept changing; try again.`);
    },
    async markCheckoutPending(organizationId) {
      await ensure(organizationId);
      await update(organizationId, "SET #pending = :yes", "attribute_exists(pk)", { ":yes": true });
    },
    async claimGrantSpent(organizationId) {
      await ensure(organizationId);
      return update(
        organizationId,
        "SET grantSpentAt = :now",
        "attribute_not_exists(grantSpentAt)",
        { ":now": Date.now() },
      );
    },
    async activateFunded(organizationId, { afterPurchase }) {
      await ensure(organizationId);
      const activate = "SET #mode = :mode, #pending = :no";
      const values = { ":mode": "credits", ":no": false, ":zero": 0 };
      const first = await update(
        organizationId,
        activate,
        "#balance > :zero AND attribute_not_exists(#mode)",
        values,
      );
      if (afterPurchase)
        await update(organizationId, activate, "#balance > :zero AND #pending = :yes", {
          ...values,
          ":yes": true,
        });
      return { firstActivation: first };
    },
  };
}
