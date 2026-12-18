import { z } from "zod";

/**
 * Enhancements an operator can switch off for a whole deployment with an environment variable.
 * Every flag defaults ON, so self-hosters keep each feature unless they opt out. Off means the
 * UI is hidden, API and tool calls are rejected and background behaviour is skipped. Database
 * migrations always run, so the columns a flag guards stay additive and inert while it is off.
 */
export const FEATURE_FLAGS = [
  "parallel_threads",
  "sub_threads",
  "routine_thread_mode",
  "thread_keys",
  "history_controls",
  "thread_close_tool",
  "thread_tools",
] as const;
const FeatureFlagSchema = z.enum(FEATURE_FLAGS);
export type FeatureFlag = z.infer<typeof FeatureFlagSchema>;

/** What the server tells web and mobile: every flag with its resolved value. */
export const FeatureFlagsSchema = z.partialRecord(FeatureFlagSchema, z.boolean());
export type FeatureFlags = Partial<Record<FeatureFlag, boolean>>;

export const FEATURE_FLAG_ENV: Record<FeatureFlag, string> = {
  parallel_threads: "RAKAZO_FEATURE_PARALLEL_THREADS",
  sub_threads: "RAKAZO_FEATURE_SUB_THREADS",
  routine_thread_mode: "RAKAZO_FEATURE_ROUTINE_THREAD_MODE",
  thread_keys: "RAKAZO_FEATURE_THREAD_KEYS",
  history_controls: "RAKAZO_FEATURE_HISTORY_CONTROLS",
  thread_close_tool: "RAKAZO_FEATURE_THREAD_CLOSE_TOOL",
  thread_tools: "RAKAZO_FEATURE_THREAD_TOOLS",
};

const OFF_VALUES = new Set(["0", "false", "off", "no", "disabled"]);

/** True unless the flag's variable is set to a false-like value (0, false, off, no, disabled). */
export function featureEnabled(
  flag: FeatureFlag,
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = env[FEATURE_FLAG_ENV[flag]]?.trim().toLowerCase();
  return raw === undefined || raw === "" || !OFF_VALUES.has(raw);
}

export function resolveFeatureFlags(
  env: Readonly<Record<string, string | undefined>>,
): Record<FeatureFlag, boolean> {
  return Object.fromEntries(FEATURE_FLAGS.map((f) => [f, featureEnabled(f, env)])) as Record<
    FeatureFlag,
    boolean
  >;
}

/** Clients treat a flag missing from an older server as on, matching the default. */
export function clientFeatureEnabled(flags: FeatureFlags | undefined, flag: FeatureFlag): boolean {
  return flags?.[flag] !== false;
}
