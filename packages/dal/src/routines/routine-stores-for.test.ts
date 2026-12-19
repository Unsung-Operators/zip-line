import { describe, expect, it } from "vitest";
import { createDalFromParts } from "../registry.js";
import type { Locks } from "../types.js";
import { routineStoresFor } from "./index.js";
import type { RoutineStore } from "./routine-store.js";
import { ROUTINE_STORE } from "./routine-store.js";

const locks = {} as Locks;

describe("routineStoresFor startup check", () => {
  it("returns undefined with the flag off, before touching any store", () => {
    const dal = createDalFromParts("dynamodb", locks, {});
    expect(routineStoresFor(dal, {})).toBeUndefined();
  });

  it("fails with a clear message when the store was built without a required loader", () => {
    const dal = {
      backend: "dynamodb",
      locks,
      store: (token: { name: string }) =>
        token.name === ROUTINE_STORE.name
          ? ({ missingLoaders: ["runActivity"] } as unknown as RoutineStore)
          : ({} as never),
    } as unknown as Parameters<typeof routineStoresFor>[0];
    expect(() => routineStoresFor(dal, { DAL_ROUTINES_APPROVALS: "true" })).toThrow(
      /DB_BACKEND=dynamodb.*no runActivity loader/,
    );
  });

  it("passes when no loader is missing", () => {
    const dal = {
      backend: "postgres",
      locks,
      store: () => ({ missingLoaders: [] }) as never,
    } as unknown as Parameters<typeof routineStoresFor>[0];
    expect(routineStoresFor(dal, { DAL_ROUTINES_APPROVALS: "true" })).toBeDefined();
  });
});
