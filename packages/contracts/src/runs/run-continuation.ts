import {
  deploymentRunSize,
  isLargerRunSize,
  normalizeRunSize,
  offeredRunSizes,
} from "./run-size.js";

type ContinueEnv = Record<string, string | undefined>;

/** Lambda's maximum function timeout, which the executor functions use (S4, #15). */
const DEFAULT_FUNCTION_TIMEOUT_MS = 15 * 60_000;
const DEFAULT_CONTINUE_AT = 0.8;
const DEFAULT_WORK_SIZE = "2gb";
const DEFAULT_UPSIZE_TOOLS = ["shell", "write_file"];

function positive(raw: string | undefined): number | undefined {
  const value = Number(raw);
  return raw?.trim() && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The function timeout the executor measures elapsed time against: `RUN_FUNCTION_TIMEOUT_MS`, default 15 minutes. */
export function runFunctionTimeoutMs(env: ContinueEnv): number {
  return positive(env.RUN_FUNCTION_TIMEOUT_MS) ?? DEFAULT_FUNCTION_TIMEOUT_MS;
}

/** The share of the timeout after which a turn checkpoints at its next step and continues in a new invocation (`RUN_CONTINUE_AT`, a fraction in (0, 1), default 0.8). */
export function runContinueAt(env: ContinueEnv): number {
  const value = positive(env.RUN_CONTINUE_AT);
  return value !== undefined && value < 1 ? value : DEFAULT_CONTINUE_AT;
}

/** Auto-upsize is on unless `RUN_AUTO_UPSIZE` is false, 0 or off. */
export function runAutoUpsizeEnabled(env: ContinueEnv): boolean {
  return !["false", "0", "off", "no"].includes(env.RUN_AUTO_UPSIZE?.trim().toLowerCase() ?? "");
}

/** Tools whose first call moves a run off a small tier (`RUN_UPSIZE_TOOLS`, comma-separated, default shell and write_file). */
export function runUpsizeTools(env: ContinueEnv): string[] {
  const listed = (env.RUN_UPSIZE_TOOLS ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  return listed.length > 0 ? listed : DEFAULT_UPSIZE_TOOLS;
}

/**
 * The "work" tier a run moves to at its first work tool call (`LAMBDA_RUN_SIZE_WORK`, default 2 GB):
 * the configured tier when offered, else the smallest offered tier above the deployment default.
 * Null when there is none, so no upsizing happens.
 */
export function workRunSize(env: ContinueEnv): string | null {
  const offered = offeredRunSizes(env);
  const configured = normalizeRunSize(env.LAMBDA_RUN_SIZE_WORK) ?? DEFAULT_WORK_SIZE;
  if (offered.includes(configured)) return configured;
  const base = deploymentRunSize(env);
  return offered.find((tier) => isLargerRunSize(tier, base)) ?? null;
}
