import type { FeatureFlag } from "@rakazo/contracts";
import { featureEnabled } from "@rakazo/contracts";
import { ClientError } from "@rakazo/core";

/** What a rejected call says when its feature is switched off for the deployment. */
export const FEATURE_OFF_MESSAGE: Record<FeatureFlag, string> = {
  parallel_threads: "Parallel threads is turned off on this server.",
  sub_threads: "Threads are turned off on this server.",
  routine_thread_mode: "Routine thread modes are turned off on this server.",
  thread_keys: "Thread keys are turned off on this server.",
  history_controls: "History controls are turned off on this server.",
  thread_close_tool: "Closing threads from a tool is turned off on this server.",
  thread_tools: "Thread tools are turned off on this server.",
};

/**
 * Whether this server has the feature on. Read from the process environment, so the API and the
 * worker agree. Thread keys, routine thread modes and the close_thread tool work through threads, so they are off
 * whenever threads are.
 */
export function serverFeatureEnabled(
  flag: FeatureFlag,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  if (!featureEnabled(flag, env)) return false;
  if (
    flag === "thread_keys" ||
    flag === "routine_thread_mode" ||
    flag === "thread_close_tool" ||
    flag === "thread_tools"
  )
    return featureEnabled("sub_threads", env);
  return true;
}

/** Refuses a call to a feature this server has switched off. */
export function assertFeatureEnabled(
  flag: FeatureFlag,
  env: Readonly<Record<string, string | undefined>> = process.env,
): void {
  if (!serverFeatureEnabled(flag, env))
    throw new ClientError("BAD_REQUEST", FEATURE_OFF_MESSAGE[flag]);
}
