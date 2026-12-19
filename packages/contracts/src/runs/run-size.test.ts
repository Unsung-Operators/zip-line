import { describe, expect, it } from "vitest";
import {
  deploymentRunSize,
  normalizeRunSize,
  offeredRunSizes,
  resolveRunSize,
} from "./run-size.js";

describe("resolveRunSize", () => {
  it("prefers the webhook call over the thread, the bot and the default", () => {
    expect(resolveRunSize({ webhook: "4gb", thread: "2gb", bot: "1gb" }, "512mb")).toBe("4gb");
    expect(resolveRunSize({ thread: "2gb", bot: "1gb" }, "512mb")).toBe("2gb");
    expect(resolveRunSize({ thread: null, bot: "1gb" }, "512mb")).toBe("1gb");
    expect(resolveRunSize({}, "512mb")).toBe("512mb");
  });

  it("skips a stored size that is no longer a tier", () => {
    expect(resolveRunSize({ webhook: "huge", thread: " 2 GB ", bot: "1gb" }, "512mb")).toBe("2gb");
  });
});

describe("deployment sizes", () => {
  it("offers every tier and defaults to 512 MB when unset", () => {
    expect(offeredRunSizes({})).toHaveLength(9);
    expect(deploymentRunSize({})).toBe("512mb");
  });

  it("narrows the list and falls back inside it", () => {
    expect(offeredRunSizes({ LAMBDA_RUN_SIZES: "4gb, 1gb,bogus" })).toEqual(["1gb", "4gb"]);
    expect(deploymentRunSize({ LAMBDA_RUN_SIZES: "4gb,1gb" })).toBe("1gb");
    expect(deploymentRunSize({ LAMBDA_RUN_SIZES: "4gb,1gb", LAMBDA_RUN_SIZE_DEFAULT: "4gb" })).toBe(
      "4gb",
    );
    expect(deploymentRunSize({ LAMBDA_RUN_SIZE_DEFAULT: "3gb" })).toBe("3gb");
  });

  it("normalizes spacing and case", () => {
    expect(normalizeRunSize(" 10 GB")).toBe("10gb");
    expect(normalizeRunSize("small")).toBeNull();
  });
});
