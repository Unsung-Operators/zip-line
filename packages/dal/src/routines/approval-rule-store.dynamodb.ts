import { createHash, randomUUID } from "node:crypto";
import { approvalRuleTargetKey } from "@rakazo/core";
import type { DynamoHandle } from "../dynamodb/client.js";
import { systemKey, tenantKey } from "../dynamodb/keys.js";
import type {
  ApprovalRuleChange,
  ApprovalRuleOwner,
  ApprovalRuleRecord,
  ApprovalRuleStore,
} from "./approval-rule-store.js";
import { ApprovalRuleStricterError, ApprovalRulesConflictError } from "./approval-rule-store.js";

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
 * - apply changes: one more item per owner, `sk = Version`, `v` bumped by every `applyRuleChanges`;
 *   the steps are folded in memory per rule key, then written with the version item in one
 *   TransactWriteItems, each item conditioned on the version just read (or not existing), so
 *   two writers racing from one version cannot both land; the loser gets a conflict error. Plain
 *   `save`, `remove` and `removeAll` bump the version item too (save and remove in the same
 *   TransactWriteItems as the rule item, conditioned on the version just read, retried when it
 *   moved), so an `expectedVersion` read before them is stale afterwards.
 * Reads are strongly consistent. Nothing is scanned.
 */
const RULE = "Rule#";
const MAX_ATTEMPTS = 8;
const VERSION = "Version";

type Item = Record<string, unknown>;

const conditionFailed = (error: unknown) =>
  (error as { name?: string }).name === "ConditionalCheckFailedException";

const canceled = (error: unknown) =>
  conditionFailed(error) || (error as { name?: string }).name === "TransactionCanceledException";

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

  /** The version item as read now, and the transaction step that moves it on from there. */
  async function versionStep(owner: ApprovalRuleOwner) {
    const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
    const pk = partition(owner);
    const current = (
      await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: { pk, sk: VERSION }, ConsistentRead: true }),
      )
    ).Item;
    const seen = Number(current?.v ?? 0);
    return {
      Put: {
        TableName: handle.table,
        Item: { pk, sk: VERSION, entity: "ApprovalRulesVersion", v: seen + 1 },
        ...(current
          ? { ConditionExpression: "v = :seen", ExpressionAttributeValues: { ":seen": seen } }
          : { ConditionExpression: "attribute_not_exists(pk)" }),
      },
    };
  }

  return {
    async version(owner) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const item = (
        await handle.doc.send(
          new GetCommand({
            TableName: handle.table,
            Key: { pk: partition(owner), sk: VERSION },
            ConsistentRead: true,
          }),
        )
      ).Item;
      return String(item?.v ?? 0);
    },

    async applyRuleChanges(_spaceId, owner, changes: readonly ApprovalRuleChange[], options = {}) {
      const { GetCommand, TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      await options.verify?.();
      const pk = partition(owner);
      const versionItem = (
        await handle.doc.send(
          new GetCommand({
            TableName: handle.table,
            Key: { pk, sk: VERSION },
            ConsistentRead: true,
          }),
        )
      ).Item;
      const seen = Number(versionItem?.v ?? 0);
      if (options.expectedVersion !== undefined && options.expectedVersion !== String(seen)) {
        throw new ApprovalRulesConflictError();
      }
      // The rules as they are now, folded through the steps in memory, by rule key.
      const before = new Map((await items(owner)).map((row) => [String(row.sk), row]));
      const after = new Map(before);
      const saved: Array<{ sk: string }> = [];
      let removed = 0;
      for (const change of changes) {
        if (change.kind === "save") {
          const sk = sortKey(change.rule.matchKind, change.rule.matchValue);
          const existing = after.get(sk);
          if (existing && change.keepStricter && existing.effect !== "always_allow") {
            throw new ApprovalRuleStricterError();
          }
          if (
            !existing ||
            existing.effect !== change.rule.effect ||
            existing.matchValue !== change.rule.matchValue
          ) {
            after.set(sk, {
              pk,
              sk,
              entity: "ApprovalRule",
              v: existing ? Number(existing.v) + 1 : 0,
              id: randomUUID().replaceAll("-", ""),
              effect: change.rule.effect,
              matchKind: change.rule.matchKind,
              matchValue: change.rule.matchValue,
              createdAt: Date.now(),
            });
          }
          saved.push({ sk });
        } else {
          const found = [...after.values()].find((row) => row.id === change.id);
          if (found) {
            after.delete(String(found.sk));
            removed += 1;
          }
        }
      }
      const writes: Array<Record<string, unknown>> = [];
      for (const [sk, row] of after) {
        if (before.get(sk) === row) continue;
        const old = before.get(sk);
        writes.push({
          Put: {
            TableName: handle.table,
            Item: row,
            ...(old
              ? {
                  ConditionExpression: "v = :seen",
                  ExpressionAttributeValues: { ":seen": old.v },
                }
              : { ConditionExpression: "attribute_not_exists(pk)" }),
          },
        });
      }
      for (const [sk, old] of before) {
        if (after.has(sk)) continue;
        writes.push({
          Delete: {
            TableName: handle.table,
            Key: { pk, sk },
            ConditionExpression: "v = :seen",
            ExpressionAttributeValues: { ":seen": old.v },
          },
        });
      }
      // The version item moves on with every call, so a racing writer from the same version loses.
      writes.push({
        Put: {
          TableName: handle.table,
          Item: { pk, sk: VERSION, entity: "ApprovalRulesVersion", v: seen + 1 },
          ...(versionItem
            ? { ConditionExpression: "v = :seen", ExpressionAttributeValues: { ":seen": seen } }
            : { ConditionExpression: "attribute_not_exists(pk)" }),
        },
      });
      try {
        await handle.doc.send(new TransactWriteCommand({ TransactItems: writes as never }));
      } catch (error) {
        if (
          conditionFailed(error) ||
          (error as { name?: string }).name === "TransactionCanceledException"
        ) {
          throw new ApprovalRulesConflictError();
        }
        throw error;
      }
      return {
        saved: saved.map(({ sk }) => toRecord(after.get(sk) as Item)),
        removed,
        version: String(seen + 1),
      };
    },

    async list(owner) {
      return (await items(owner))
        .map(toRecord)
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || a.id.localeCompare(b.id));
    },

    async save(owner, input, options) {
      const { GetCommand, TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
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
            new TransactWriteCommand({
              TransactItems: [
                {
                  Put: {
                    TableName: handle.table,
                    Item: item,
                    ...(existing
                      ? {
                          ConditionExpression: "v = :seen",
                          ExpressionAttributeValues: { ":seen": existing.v },
                        }
                      : { ConditionExpression: "attribute_not_exists(pk)" }),
                  },
                },
                await versionStep(owner),
              ] as never,
            }),
          );
          return toRecord(item);
        } catch (error) {
          if (!canceled(error)) throw error;
        }
      }
      throw new Error("Approval rule kept changing; gave up saving it.");
    },

    async remove(owner, id) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
        const item = (await items(owner)).find((row) => row.id === id);
        if (!item) return false;
        try {
          await handle.doc.send(
            new TransactWriteCommand({
              TransactItems: [
                {
                  Delete: {
                    TableName: handle.table,
                    Key: { pk: item.pk, sk: item.sk },
                    ConditionExpression: "id = :id",
                    ExpressionAttributeValues: { ":id": id },
                  },
                },
                await versionStep(owner),
              ] as never,
            }),
          );
          return true;
        } catch (error) {
          if (!canceled(error)) throw error;
        }
      }
      throw new Error("Approval rule kept changing; gave up removing it.");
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
      if (rows.length) {
        const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: { pk: partition(owner), sk: VERSION },
            UpdateExpression: "SET v = if_not_exists(v, :zero) + :one, entity = :entity",
            ExpressionAttributeValues: { ":zero": 0, ":one": 1, ":entity": "ApprovalRulesVersion" },
          }),
        );
      }
      return rows.length;
    },
  };
}
