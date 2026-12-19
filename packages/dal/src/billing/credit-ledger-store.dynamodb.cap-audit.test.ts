import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { systemKey } from "../dynamodb/keys.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoCreditLedgerStore } from "./credit-ledger-store.dynamodb.js";

describe.skipIf(!dynamoTestEndpoint)("DynamoDB usage cap audit (D7)", () => {
  it("records a usage_cap_changed event for every cap change", async () => {
    const handle = await createTestHandle();
    const store = createDynamoCreditLedgerStore(handle);
    const userId = `user${randomUUID().replaceAll("-", "")}`;
    await store.setUserCap(userId, 5_000_000);
    await store.setUserCap(userId, 7_000_000);
    await store.setUserCap(userId, null);

    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": systemKey("CreditCapAudit", userId) },
        ConsistentRead: true,
      }),
    );
    const events = (result.Items ?? []).sort((a, b) => String(a.sk).localeCompare(String(b.sk)));
    expect(events.map((e) => [e.kind, e.previousMicros, e.capMicros, e.by])).toEqual([
      ["usage_cap_changed", null, 5_000_000, "operator"],
      ["usage_cap_changed", 5_000_000, 7_000_000, "operator"],
      ["usage_cap_changed", 7_000_000, null, "operator"],
    ]);
  });

  it("writes no event when the cap is refused", async () => {
    const handle = await createTestHandle();
    const store = createDynamoCreditLedgerStore(handle);
    const userId = `user${randomUUID().replaceAll("-", "")}`;
    await expect(store.setUserCap(userId, -1)).rejects.toThrow();
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const result = await handle.doc.send(
      new QueryCommand({
        TableName: handle.table,
        KeyConditionExpression: "pk = :pk",
        ExpressionAttributeValues: { ":pk": systemKey("CreditCapAudit", userId) },
        ConsistentRead: true,
      }),
    );
    expect(result.Items ?? []).toEqual([]);
  });
});
