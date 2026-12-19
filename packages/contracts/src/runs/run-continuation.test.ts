import { describe, expect, it } from "vitest";
import {
  runAutoUpsizeEnabled,
  runContinueAt,
  runFunctionTimeoutMs,
  runUpsizeTools,
  workRunSize,
} from "./run-continuation.js";
import { isLargerRunSize } from "./run-size.js";

describe("run continuation settings", () => {
  it("defaults to 80% of a 15 minute timeout, on", () => {
    expect(runFunctionTimeoutMs({})).toBe(900_000);
    expect(runContinueAt({})).toBe(0.8);
    expect(runAutoUpsizeEnabled({})).toBe(true);
    expect(runUpsizeTools({})).toEqual(["shell", "write_file"]);
    expect(workRunSize({})).toBe("2gb");
  });

  it("reads settings and ignores nonsense", () => {
    expect(runFunctionTimeoutMs({ RUN_FUNCTION_TIMEOUT_MS: "60000" })).toBe(60_000);
    expect(runFunctionTimeoutMs({ RUN_FUNCTION_TIMEOUT_MS: "soon" })).toBe(900_000);
    expect(runContinueAt({ RUN_CONTINUE_AT: "0.5" })).toBe(0.5);
    expect(runContinueAt({ RUN_CONTINUE_AT: "1.5" })).toBe(0.8);
    expect(runAutoUpsizeEnabled({ RUN_AUTO_UPSIZE: "off" })).toBe(false);
    expect(runUpsizeTools({ RUN_UPSIZE_TOOLS: "shell, python" })).toEqual(["shell", "python"]);
  });

  it("picks the work tier from what is offered", () => {
    expect(workRunSize({ LAMBDA_RUN_SIZE_WORK: "4gb" })).toBe("4gb");
    expect(workRunSize({ LAMBDA_RUN_SIZES: "512mb,3gb" })).toBe("3gb");
    expect(workRunSize({ LAMBDA_RUN_SIZES: "512mb" })).toBeNull();
  });

  it("orders the tiers", () => {
    expect(isLargerRunSize("2gb", "512mb")).toBe(true);
    expect(isLargerRunSize("512mb", "2gb")).toBe(false);
    expect(isLargerRunSize("2gb", "huge")).toBe(false);
  });
});
