/** Memory tiers of the Lambda run executor, smallest first (S3, #14). */
const RUN_SIZE_TIERS = ["256mb", "512mb", "1gb", "2gb", "3gb", "4gb", "6gb", "8gb", "10gb"];

/** The smallest tier that runs a chat-only turn. */
const FALLBACK_RUN_SIZE = "512mb";

type SizeEnv = Record<string, string | undefined>;

/** The tier name for a user-supplied value such as "2GB" or " 2 gb ", or null when it is not a tier. */
export function normalizeRunSize(raw: string | null | undefined): string | null {
  const value = raw?.trim().toLowerCase().replace(/\s+/g, "");
  return value && RUN_SIZE_TIERS.includes(value) ? value : null;
}

/** Tiers this deployment offers: `LAMBDA_RUN_SIZES` (comma-separated) narrows the list, unset offers all. */
export function offeredRunSizes(env: SizeEnv): string[] {
  const listed = (env.LAMBDA_RUN_SIZES ?? "")
    .split(",")
    .map((item) => normalizeRunSize(item))
    .filter((item): item is string => item !== null);
  return listed.length > 0
    ? RUN_SIZE_TIERS.filter((tier) => listed.includes(tier))
    : RUN_SIZE_TIERS;
}

/** The deployment default: `LAMBDA_RUN_SIZE_DEFAULT` when offered, else 512 MB, else the smallest offered. */
export function deploymentRunSize(env: SizeEnv): string {
  const offered = offeredRunSizes(env);
  const configured = normalizeRunSize(env.LAMBDA_RUN_SIZE_DEFAULT);
  if (configured && offered.includes(configured)) return configured;
  return offered.includes(FALLBACK_RUN_SIZE)
    ? FALLBACK_RUN_SIZE
    : (offered[0] ?? FALLBACK_RUN_SIZE);
}

/** Whether agent runs execute on Lambda (`RUN_EXECUTOR=lambda`); anything else keeps today's executor. */
export function lambdaExecutorEnabled(env: SizeEnv): boolean {
  return env.RUN_EXECUTOR?.trim().toLowerCase() === "lambda";
}

/** The most specific size set wins: the webhook call, then the thread, then the bot, then the deployment default. */
export function resolveRunSize(
  choice: { webhook?: string | null; thread?: string | null; bot?: string | null },
  deploymentDefault: string,
): string {
  return (
    normalizeRunSize(choice.webhook) ??
    normalizeRunSize(choice.thread) ??
    normalizeRunSize(choice.bot) ??
    deploymentDefault
  );
}

/** Whether tier `a` has more memory than tier `b`. False when either is not a tier. */
export function isLargerRunSize(a: string, b: string): boolean {
  const left = RUN_SIZE_TIERS.indexOf(a);
  const right = RUN_SIZE_TIERS.indexOf(b);
  return left >= 0 && right >= 0 && left > right;
}
