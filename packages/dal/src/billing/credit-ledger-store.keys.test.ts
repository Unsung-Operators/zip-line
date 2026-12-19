import { describe, expect, it } from "vitest";
import { creditLotRank } from "./credit-ledger-store.dynamodb.shared.js";

describe("credit lot sort keys", () => {
  it("orders lots by expiry with never-expiring lots last", () => {
    const ranks = [new Date(5), new Date(1_700_000_000_000), null, new Date(900)].map(
      creditLotRank,
    );
    expect([...ranks].sort()).toEqual([ranks[0], ranks[3], ranks[1], ranks[2]].sort());
    expect(ranks[2]).toBe("999999999999999");
    expect(creditLotRank(new Date(5)) < creditLotRank(new Date(900))).toBe(true);
    expect(creditLotRank(new Date(1_700_000_000_000)) < creditLotRank(null)).toBe(true);
  });
});
