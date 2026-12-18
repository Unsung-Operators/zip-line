import { describe, expect, it } from "vitest";
import { assertFeatureEnabled, serverFeatureEnabled } from "./features.js";

describe("server feature flags", () => {
  it("are on by default", () => {
    expect(serverFeatureEnabled("sub_threads", {})).toBe(true);
    expect(serverFeatureEnabled("history_controls", {})).toBe(true);
    expect(() => assertFeatureEnabled("thread_keys", {})).not.toThrow();
  });

  it("turn one feature off without touching the others", () => {
    const env = { RAKAZO_FEATURE_HISTORY_CONTROLS: "false" };
    expect(serverFeatureEnabled("history_controls", env)).toBe(false);
    expect(serverFeatureEnabled("sub_threads", env)).toBe(true);
    expect(() => assertFeatureEnabled("history_controls", env)).toThrow("turned off");
  });

  it("switch thread keys and routine thread modes off with threads", () => {
    const env = { RAKAZO_FEATURE_SUB_THREADS: "0" };
    expect(serverFeatureEnabled("thread_keys", env)).toBe(false);
    expect(serverFeatureEnabled("routine_thread_mode", env)).toBe(false);
    expect(serverFeatureEnabled("parallel_threads", env)).toBe(true);
  });

  it("switches the close-thread tool off on its own flag or with threads", () => {
    expect(serverFeatureEnabled("thread_close_tool", {})).toBe(true);
    expect(
      serverFeatureEnabled("thread_close_tool", { RAKAZO_FEATURE_THREAD_CLOSE_TOOL: "off" }),
    ).toBe(false);
    expect(serverFeatureEnabled("thread_close_tool", { RAKAZO_FEATURE_SUB_THREADS: "0" })).toBe(
      false,
    );
    expect(serverFeatureEnabled("sub_threads", { RAKAZO_FEATURE_THREAD_CLOSE_TOOL: "0" })).toBe(
      true,
    );
  });
});

describe("thread tools flag", () => {
  it("is on by default, off on its own flag, and off with sub-threads", () => {
    expect(serverFeatureEnabled("thread_tools", {})).toBe(true);
    expect(serverFeatureEnabled("thread_tools", { RAKAZO_FEATURE_THREAD_TOOLS: "off" })).toBe(
      false,
    );
    expect(serverFeatureEnabled("thread_tools", { RAKAZO_FEATURE_SUB_THREADS: "0" })).toBe(false);
  });
});
