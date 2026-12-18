import type { WakeEnvelope, WakeScheduler, WakeTimer } from "./types.js";

type Clock = {
  now(): number;
  setTimeout(run: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
};

const systemClock: Clock = {
  now: () => Date.now(),
  setTimeout: (run, ms) => {
    const handle = setTimeout(run, ms);
    handle.unref?.();
    return handle;
  },
  clearTimeout: (handle) => clearTimeout(handle as ReturnType<typeof setTimeout>),
};

/** In-process scheduler for local development and tests. */
export function createMemoryWakeScheduler(
  fire: (envelope: WakeEnvelope) => Promise<void> | void,
  clock: Clock = systemClock,
): WakeScheduler & { pending(): string[] } {
  const timers = new Map<string, unknown>();
  const cancel = (key: string) => {
    const handle = timers.get(key);
    if (handle === undefined) return;
    clock.clearTimeout(handle);
    timers.delete(key);
  };
  return {
    async schedule({ key, at, payload }: WakeTimer) {
      cancel(key);
      const handle = clock.setTimeout(
        () => {
          timers.delete(key);
          void Promise.resolve(fire({ key, dueAt: at.toISOString(), payload })).catch(() => {});
        },
        Math.max(0, at.getTime() - clock.now()),
      );
      timers.set(key, handle);
    },
    async cancel(key) {
      cancel(key);
    },
    async close() {
      for (const key of [...timers.keys()]) cancel(key);
    },
    pending: () => [...timers.keys()],
  };
}
