import type { Dal } from "@rakazo/dal";
import { describe, expect, it } from "vitest";
import { authDatabase } from "./auth-database.js";

const dalWith = (adapter: unknown) =>
  ({ store: () => ({ adapter: () => adapter }) }) as unknown as Dal;

describe("authDatabase", () => {
  it("keeps the Prisma adapter unless the mode is dal", () => {
    expect(authDatabase(dalWith("dynamo"), {})).toBeUndefined();
    expect(authDatabase(dalWith("dynamo"), { AUTH_STORE_MODE: "legacy" })).toBeUndefined();
  });

  it("uses the store's adapter in dal mode", () => {
    expect(authDatabase(dalWith("dynamo"), { AUTH_STORE_MODE: "dal" })).toBe("dynamo");
  });
});
