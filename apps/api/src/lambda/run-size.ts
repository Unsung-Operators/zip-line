/** Executor sizes a caller may request; the same tiers the CDK stack defines. */
export const RUN_SIZES = ["small", "medium", "large", "xlarge"] as const;
export type RunSize = (typeof RUN_SIZES)[number];

export type RunSizeRequest = { ok: true; size: RunSize | undefined } | { ok: false; error: string };

/**
 * Reads the requested run size from `?size=` or the `x-run-size` header. Only checked when
 * `LAMBDA_RUN_SIZES` is set (a comma-separated allow list); with it unset every request passes
 * and no size is read, so the default behaviour is unchanged. Choosing the size and recording it
 * on the run belongs to #14.
 */
export function requestedRunSize(
  request: { url: string; header: (name: string) => string | undefined },
  allowed: string | undefined = process.env.LAMBDA_RUN_SIZES,
): RunSizeRequest {
  const list = (allowed ?? "")
    .split(",")
    .map((item) => item.trim())
    .filter(Boolean);
  if (list.length === 0) return { ok: true, size: undefined };
  const query = new URL(request.url, "http://localhost").searchParams.get("size");
  const raw = query ?? request.header("x-run-size");
  if (!raw) return { ok: true, size: undefined };
  const size = raw.trim().toLowerCase();
  if (!(RUN_SIZES as readonly string[]).includes(size) || !list.includes(size)) {
    return { ok: false, error: `Unsupported run size. Allowed: ${list.join(", ")}` };
  }
  return { ok: true, size: size as RunSize };
}
