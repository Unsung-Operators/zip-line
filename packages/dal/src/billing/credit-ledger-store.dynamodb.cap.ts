import { randomUUID } from "node:crypto";
import { MODEL_CREDIT_CAP_REACHED_ERROR } from "@rakazo/core";
import type { DynamoHandle } from "../dynamodb/client.js";
import { systemKey } from "../dynamodb/keys.js";
import type { DynamoWriteSet } from "../dynamodb/unit-of-work.js";
import type { Item } from "./credit-ledger-store.dynamodb.shared.js";
import { ATTEMPTS, named, num } from "./credit-ledger-store.dynamodb.shared.js";
import type { UserCapStatus } from "./credit-ledger-store.js";

/**
 * The per-user model credit cap of the DynamoDB ledger store. One item per user,
 * `pk = SYS#CreditUserCap#<userId>`, `sk = #`:
 *
 * - `committedMicros`: what the user's attributed calls cost, holds included. Every reserve
 *   adds its amount and every settlement adds its difference, in the same transaction that
 *   writes the entry, so it is exact and survives the deletion of entries.
 * - `capMicros` and `remainingMicros` (`cap - committed`): only while a cap is set. DynamoDB
 *   conditions cannot add numbers, so the item keeps the remainder and a reserve is
 *   `remainingMicros >= amount`. Two reserves of one user cannot both pass on the same item.
 *
 * Whether a cap is set decides which update a transaction carries (the item is read first);
 * the condition on `remainingMicros` existing or not makes a transaction that read a stale
 * cap fail, and the caller re-reads.
 */
const USER_CAPS = "CreditUserCap";
const MAX_CAP_MICROS = 10_000_000_000;
/**
 * The audit journal of cap changes, the DynamoDB counterpart of the Postgres `billing_audit_events`
 * row of kind `usage_cap_changed`: `pk = SYS#CreditCapAudit#<userId>`, `sk = E#<createdMs>#<uuid>`,
 * written in the same transaction as the cap item, so a change never lands without its record.
 */
const CAP_AUDIT = "CreditCapAudit";
const capAuditKey = (userId: string, createdMs: number) => ({
  pk: systemKey(CAP_AUDIT, userId),
  sk: `E#${String(createdMs).padStart(15, "0")}#${randomUUID()}`,
});
const userCapKey = (userId: string) => ({ pk: systemKey(USER_CAPS, userId), sk: "#" });

type UserCapRead = { capped: boolean; remaining: number };

export function createUserCaps(
  handle: DynamoHandle,
  get: (key: Record<string, unknown>) => Promise<Item | undefined>,
) {
  const read = async (userId: string): Promise<{ item?: Item; state: UserCapRead }> => {
    const item = await get(userCapKey(userId));
    const capped = typeof item?.remainingMicros === "number";
    return { item, state: { capped, remaining: num(item?.remainingMicros) } };
  };

  async function status(userId: string): Promise<UserCapStatus> {
    const { item, state } = await read(userId);
    return {
      capMicros: state.capped ? num(item?.capMicros) : null,
      committedMicros: num(item?.committedMicros),
      remainingMicros: state.capped ? Math.max(state.remaining, 0) : null,
    };
  }

  return {
    /** Throws the cap error when a capped user cannot hold `amount` more. */
    async check(userId: string, amount: number): Promise<UserCapRead> {
      const { state } = await read(userId);
      if (state.capped && state.remaining < amount) throw new Error(MODEL_CREDIT_CAP_REACHED_ERROR);
      return state;
    },

    /** The cap state to build an update from, without refusing. */
    async state(userId: string): Promise<UserCapRead> {
      return (await read(userId)).state;
    },

    /** Adds `delta` (negative gives back) to the user's committed credits in `writes`. */
    apply(writes: DynamoWriteSet, userId: string, state: UserCapRead, delta: number, hold = false) {
      if (delta === 0) return;
      writes.update(
        userCapKey(userId),
        state.capped
          ? {
              expression: "SET #entity = :entity ADD committedMicros :delta, remainingMicros :back",
              condition: hold
                ? "attribute_exists(remainingMicros) AND remainingMicros >= :delta"
                : "attribute_exists(remainingMicros)",
              names: { "#entity": "entity" },
              values: { ":entity": USER_CAPS, ":delta": delta, ":back": -delta },
            }
          : {
              expression: "SET #entity = :entity ADD committedMicros :delta",
              condition: "attribute_not_exists(remainingMicros)",
              names: { "#entity": "entity" },
              values: { ":entity": USER_CAPS, ":delta": delta },
            },
      );
    },

    status,

    async set(userId: string, capMicros: number | null): Promise<UserCapStatus> {
      if (
        capMicros !== null &&
        (!Number.isSafeInteger(capMicros) || capMicros < 0 || capMicros > MAX_CAP_MICROS)
      )
        throw new Error("Usage cap must be between $0 and $10,000");
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      for (let attempt = 0; attempt < ATTEMPTS; attempt++) {
        const { item } = await read(userId);
        const committed = num(item?.committedMicros);
        const values: Record<string, unknown> = { ":entity": USER_CAPS, ":committed": committed };
        let expression = "SET #entity = :entity, committedMicros = :committed";
        if (capMicros === null) expression += " REMOVE capMicros, remainingMicros";
        else {
          expression += ", capMicros = :cap, remainingMicros = :remaining";
          values[":cap"] = capMicros;
          values[":remaining"] = capMicros - committed;
        }
        try {
          const now = Date.now();
          await handle.doc.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Update: {
                    TableName: handle.table,
                    Key: userCapKey(userId),
                    UpdateExpression: expression,
                    // Only if no reserve or settlement moved the counter since it was read.
                    ConditionExpression: item
                      ? "committedMicros = :committed"
                      : "attribute_not_exists(pk)",
                    ExpressionAttributeNames: { "#entity": "entity" },
                    ExpressionAttributeValues: values,
                  },
                },
                {
                  Put: {
                    TableName: handle.table,
                    Item: {
                      ...capAuditKey(userId, now),
                      entity: CAP_AUDIT,
                      kind: "usage_cap_changed",
                      userId,
                      previousMicros: typeof item?.capMicros === "number" ? item.capMicros : null,
                      capMicros,
                      by: "operator",
                      createdAt: now,
                    },
                  },
                },
              ],
            }),
          );
          return status(userId);
        } catch (error) {
          if (!named(error, "TransactionCanceledException")) throw error;
        }
      }
      throw new Error("The usage cap changed too often to set; try again.");
    },
  };
}
