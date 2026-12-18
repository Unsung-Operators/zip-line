import type { WakeEnvelope } from "./types.js";

/** Milliseconds between the time a timer was due and the time its handler started. */
export function wakeLagMs(envelope: Pick<WakeEnvelope, "dueAt">, now = Date.now()): number {
  return now - new Date(envelope.dueAt).getTime();
}

type WakeLatencySummary = { count: number; p50: number; p95: number; max: number };

/** Keeps the last `limit` lags so a deployment can log or export p50/p95 against the target. */
export function createWakeLatencyRecorder(limit = 1000) {
  const lags: number[] = [];
  return {
    record(lagMs: number) {
      lags.push(lagMs);
      if (lags.length > limit) lags.shift();
    },
    summary(): WakeLatencySummary {
      const sorted = [...lags].sort((a, b) => a - b);
      const at = (q: number) =>
        sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? 0;
      return { count: sorted.length, p50: at(0.5), p95: at(0.95), max: sorted.at(-1) ?? 0 };
    },
  };
}
