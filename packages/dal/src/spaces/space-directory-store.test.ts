import { describe, expect, it } from "vitest";
import type { SpaceCandidate } from "./space-directory-store.js";
import { pickOpenedSpace } from "./space-directory-store.js";

const space = (spaceId: string, over: Partial<SpaceCandidate> = {}): SpaceCandidate => ({
  spaceId,
  paused: false,
  isDefault: false,
  createdAt: 1,
  ...over,
});

describe("pickOpenedSpace", () => {
  it("is undefined without a Space", () => {
    expect(pickOpenedSpace([])).toBeUndefined();
  });

  it("opens an unpaused Space before a paused one", () => {
    const picked = pickOpenedSpace([space("a", { paused: true, isDefault: true }), space("b")]);
    expect(picked).toEqual({ spaceId: "b", paused: false });
  });

  it("opens a paused Space when it is the last", () => {
    expect(pickOpenedSpace([space("a", { paused: true })])).toEqual({
      spaceId: "a",
      paused: true,
    });
  });

  it("prefers the default Space, then the oldest, then the lowest id", () => {
    expect(pickOpenedSpace([space("a"), space("b", { isDefault: true })])?.spaceId).toBe("b");
    expect(
      pickOpenedSpace([space("a", { createdAt: 5 }), space("b", { createdAt: 2 })])?.spaceId,
    ).toBe("b");
    expect(pickOpenedSpace([space("b"), space("a")])?.spaceId).toBe("a");
  });
});
