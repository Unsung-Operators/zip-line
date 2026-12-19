import { describe, expect, it } from "vitest";
import { compareRows, pinnedValues, rowMatches } from "./auth-adapter-where.js";

const row = { id: "1", email: "Ada@Example.com", count: 3, deletedAt: null };

describe("auth adapter where clauses", () => {
  it("matches equality, case-insensitive equality and null", () => {
    expect(rowMatches(row, [{ field: "id", value: "1" }])).toBe(true);
    expect(rowMatches(row, [{ field: "email", value: "ada@example.com" }])).toBe(false);
    expect(
      rowMatches(row, [{ field: "email", value: "ada@example.com", mode: "insensitive" }]),
    ).toBe(true);
    expect(rowMatches(row, [{ field: "deletedAt", value: null }])).toBe(true);
  });

  it("combines clauses left to right", () => {
    expect(
      rowMatches(row, [
        { field: "id", value: "2" },
        { field: "count", value: 3, connector: "OR" },
      ]),
    ).toBe(true);
    expect(
      rowMatches(row, [
        { field: "id", value: "1" },
        { field: "count", value: 4, operator: "gt" },
      ]),
    ).toBe(false);
    expect(rowMatches(row, [])).toBe(true);
  });

  it("supports in, not_in, contains and ne", () => {
    expect(rowMatches(row, [{ field: "id", value: ["1", "2"], operator: "in" }])).toBe(true);
    expect(rowMatches(row, [{ field: "id", value: ["1"], operator: "not_in" }])).toBe(false);
    expect(rowMatches(row, [{ field: "email", value: "@Example", operator: "contains" }])).toBe(
      true,
    );
    expect(rowMatches(row, [{ field: "deletedAt", value: null, operator: "ne" }])).toBe(false);
  });

  it("pins an indexed field only for a pure AND of equalities", () => {
    const indexed = (field: string) => field === "email";
    expect(pinnedValues([{ field: "email", value: "a" }], indexed)).toEqual({
      field: "email",
      values: ["a"],
    });
    expect(
      pinnedValues(
        [
          { field: "email", value: "a" },
          { field: "id", value: "x", connector: "OR" },
        ],
        indexed,
      ),
    ).toBeUndefined();
    expect(pinnedValues([{ field: "count", value: "a" }], indexed)).toBeUndefined();
  });

  it("orders rows with missing values first", () => {
    expect(compareRows({ a: 1 }, { a: 2 }, "a")).toBeLessThan(0);
    expect(compareRows({}, { a: 2 }, "a")).toBeLessThan(0);
  });
});
