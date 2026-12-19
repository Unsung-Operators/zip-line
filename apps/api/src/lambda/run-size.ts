import { lambdaExecutorEnabled, normalizeRunSize, offeredRunSizes } from "@rakazo/contracts";

type RunSizeRequest = { ok: true; size: string | undefined } | { ok: false; error: string };

/**
 * Reads the requested run size from `?size=` or the `x-run-size` header, for example `?size=2gb`.
 * Only checked with `RUN_EXECUTOR=lambda` or a `LAMBDA_RUN_SIZES` list; otherwise nothing is read
 * and nothing is rejected, so the default behaviour is unchanged. A size that is not an offered
 * tier is refused.
 */
export function requestedRunSize(
  request: { url: string; header: (name: string) => string | undefined },
  env: Record<string, string | undefined> = process.env,
): RunSizeRequest {
  if (!lambdaExecutorEnabled(env) && !env.LAMBDA_RUN_SIZES?.trim()) {
    return { ok: true, size: undefined };
  }
  const query = new URL(request.url, "http://localhost").searchParams.get("size");
  const raw = query ?? request.header("x-run-size");
  if (!raw) return { ok: true, size: undefined };
  const size = normalizeRunSize(raw);
  const offered = offeredRunSizes(env);
  if (!size || !offered.includes(size)) {
    return { ok: false, error: `Unsupported run size. Allowed: ${offered.join(", ")}` };
  }
  return { ok: true, size };
}
