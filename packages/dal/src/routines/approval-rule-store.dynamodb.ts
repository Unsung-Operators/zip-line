import { createHash, randomUUID } from "node:crypto";
import { approvalRuleTargetKey } from "@rakazo/core";
import type { DynamoHandle } from "../dynamodb/client.js";
import { systemKey, tenantKey } from "../dynamodb/keys.js";
import type {
  ApprovalRuleOwner,
  ApprovalRuleRecord,
  ApprovalRuleStore,
} from "./approval-rule-store.js";
import { ApprovalRuleStricterError } from "./approval-rule-store.js";

/**
 * Key design. One partition per owner: `pk = SYS#AccountApprovalRules#<userId>` for an account's
 * rules and `T#<space>#ApprovalRules#<userId>` for a member's copy in a Space. One item per match,
 * `sk = Rule#<sha256 of matchKind and approvalRuleTargetKey>`, with `entity = ApprovalRule`, `id`,
 * `effect`, `matchKind`, `matchValue`, `createdAt` (epoch ms) and `v`. Because the match is the
 * key, "one rule per match whatever its effect or spelling" is a property of the key and the
 * advisory lock of the Postgres implementation is not needed. Access patterns:
 * - list: one Query on the partition (a member has tens of rules), sorted here by `createdAt`;
 * - save: GetItem on the match key, then PutItem conditional on the version just read (or on the
 *   item not existing), so two saves of different effects cannot both land;
 * - remove by id: Query the partition for the id, then conditional DeleteItem on that id;
 * - remove all: Query, then BatchWrite deletes.
 * Reads are strongly consistent. Nothing is scanned.
 */
const RULE = "Rule#";
const MAX_ATTEMPTS = 8;

type Item = Record<string, unknown>;

const conditionFailed = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";

const partition = (owner: ApprovalRuleOwner) =>
  owner.kind === "account"
    ? systemKey("AccountApprovalRules", owner.userId)
    : tenantKey(owner.spaceId, "ApprovalRules", owner.userId);

const sortKey = (matchKind: string, matchValue: string) =>
  `${RULE}${createHash("sha256")
    .update(`${matchKind}\u0000${approvalRuleTargetKey(matchKind, matchValue)}`)
    .digest("hex")}`;

function toRecord(item: Item): ApprovalRuleRecord {
  return {
    id: String(item.id),
    effect: String(item.effect),
    matchKind: String(item.matchKind),
    matchValue: String(item.matchValue),
    createdAt: new Date(Number(item.createdAt)),
  };
}

export function createDynamoApprovalRuleStore(handle: DynamoHandle): ApprovalRuleStore {
  async function items(owner: ApprovalRuleOwner): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: Item[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :rule)",
          ExpressionAttributeValues: { ":pk": partition(owner), ":rule": RULE },
          ConsistentRead: true,
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      found.push(...((page.Items ?? []) as Item[]));
      start = page.LastEvaluatedKey;
    } while (start);
    return found;
  }

  return {
    async list(owner) {
      return (await items(owner))
        .map(toRecord)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    },

    async save(owner, input, options) {
      const { GetCommand, PutCommand } = await import("@aws-sdk/lib-dynamodb");
      const key = { pk: partition(owner), sk: sortKey(input.matchKind, input.matchValue) };
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const existing = (
          await handle.doc.send(
            new GetCommand({ TableName: handle.table, Key: key, ConsistentRead: true }),
          )
        ).Item;
        if (existing && options?.keepStricter && existing.effect !== "always_allow") {
          throw new ApprovalRuleStricterError();
        }
        if (
          existing &&
          existing.effect === input.effect &&
          existing.matchValue === input.matchValue
        ) {
          return toRecord(existing);
        }
        const item: Item = {
          ...key,
          entity: "ApprovalRule",
          v: existing ? Number(existing.v) + 1 : 0,
          id: randomUUID().replaceAll("-", ""),
          effect: input.effect,
          matchKind: input.matchKind,
          matchValue: input.matchValue,
          createdAt: Date.now(),
        };
        try {
          await handle.doc.send(
            new PutCommand({
              TableName: handle.table,
              Item: item,
              ...(existing
                ? {
                    ConditionExpression: "v = :seen",
                    ExpressionAttributeValues: { ":seen": existing.v },
                  }
                : { ConditionExpression: "attribute_not_exists(pk)" }),
            }),
          );
          return toRecord(item);
        } catch (error) {
          if (!conditionFailed(error)) throw error;
        }
      }
      throw new Error("Approval rule kept changing; gave up saving it.");
    },

    async remove(owner, id) {
      const { DeleteCommand } = await import("@aws-sdk/lib-dynamodb");
      const item = (await items(owner)).find((row) => row.id === id);
      if (!item) return false;
      try {
        await handle.doc.send(
          new DeleteCommand({
            TableName: handle.table,
            Key: { pk: item.pk, sk: item.sk },
            ConditionExpression: "id = :id",
            ExpressionAttributeValues: { ":id": id },
          }),
        );
        return true;
      } catch (error) {
        if (conditionFailed(error)) return false;
        throw error;
      }
    },

    async removeAll(owner) {
      const { BatchWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const rows = await items(owner);
      for (let i = 0; i < rows.length; i += 25) {
        let pending = rows.slice(i, i + 25).map((row) => ({
          DeleteRequest: { Key: { pk: row.pk, sk: row.sk } },
        }));
        for (let attempt = 0; pending.length && attempt < MAX_ATTEMPTS; attempt++) {
          const result = await handle.doc.send(
            new BatchWriteCommand({ RequestItems: { [handle.table]: pending } }),
          );
          pending = (result.UnprocessedItems?.[handle.table] ?? []) as typeof pending;
        }
        if (pending.length) throw new Error("Could not remove every approval rule.");
      }
      return rows.length;
    },
  };
}
