import { describe, expect, it } from "vitest";
import { resolveDbBackend } from "./config.js";
import { createDalFromParts, registerStore } from "./registry.js";
import { defineStore } from "./types.js";

describe("DB_BACKEND", () => {
  it("defaults to postgres", () => {
    expect(resolveDbBackend({})).toBe("postgres");
  });
  it("selects dynamodb, case-insensitively, and accepts DATA_BACKEND", () => {
    expect(resolveDbBackend({ DB_BACKEND: " DynamoDB " })).toBe("dynamodb");
    expect(resolveDbBackend({ DATA_BACKEND: "dynamodb" })).toBe("dynamodb");
  });
  it("rejects anything else", () => {
    expect(() => resolveDbBackend({ DB_BACKEND: "mysql" })).toThrow(/Unknown DB_BACKEND/);
  });
});

describe("store registry", () => {
  const locks = { withLock: async () => undefined as never };
  const Greeter = defineStore<{ hi(): string }>("test.Greeter");
  registerStore(Greeter, {
    postgres: () => ({ hi: () => "pg" }),
  });

  it("returns the implementation for the active backend, once", () => {
    const dal = createDalFromParts("postgres", locks, {});
    expect(dal.store(Greeter).hi()).toBe("pg");
    expect(dal.store(Greeter)).toBe(dal.store(Greeter));
  });
  it("says which backend lacks an implementation", () => {
    const dal = createDalFromParts("dynamodb", locks, {});
    expect(() => dal.store(Greeter)).toThrow(/no dynamodb implementation/);
  });
  it("refuses to register a store twice", () => {
    expect(() => registerStore(Greeter, {})).toThrow(/already registered/);
  });
});
