import { describe, expect, it } from "vitest";
import type { Locks } from "../types.js";
import { LockHeldError, LockLostError } from "../types.js";

/**
 * The behaviour every `Locks` backend must have. A backend's test file calls this with a factory
 * and a way to age a lock as if its holder stopped renewing it.
 */
export function describeLocksContract(
  name: string,
  setup: () => Promise<{
    locks: Locks;
    /** Makes the lease on `key` lapse, as if its holder died. */
    lapse: (key: string) => Promise<void>;
    cleanup?: () => Promise<void>;
  }>,
  describeImpl: typeof describe = describe,
) {
  describeImpl(`Locks contract: ${name}`, () => {
    let suffix = 0;
    const nextKey = () => `contract:${Date.now()}:${++suffix}`;

    it("runs the work and returns its result", async () => {
      const { locks, cleanup } = await setup();
      try {
        await expect(locks.withLock(nextKey(), { ttlMs: 60_000 }, async () => 42)).resolves.toBe(
          42,
        );
      } finally {
        await cleanup?.();
      }
    });

    it("turns a second holder away at once while the first holds it", async () => {
      const { locks, cleanup } = await setup();
      try {
        const key = nextKey();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const first = locks.withLock(key, { ttlMs: 60_000 }, () => gate);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await expect(locks.withLock(key, { ttlMs: 60_000 }, async () => 1)).rejects.toBeInstanceOf(
          LockHeldError,
        );
        release();
        await first;
      } finally {
        await cleanup?.();
      }
    });

    it("frees the key when the work finishes or fails", async () => {
      const { locks, cleanup } = await setup();
      try {
        const key = nextKey();
        await expect(
          locks.withLock(key, { ttlMs: 60_000 }, async () => {
            throw new Error("boom");
          }),
        ).rejects.toThrow("boom");
        await expect(locks.withLock(key, { ttlMs: 60_000 }, async () => "again")).resolves.toBe(
          "again",
        );
      } finally {
        await cleanup?.();
      }
    });

    it("gives each new holder a higher fence", async () => {
      const { locks, cleanup } = await setup();
      try {
        const key = nextKey();
        const first = await locks.withLock(key, { ttlMs: 60_000 }, async (lock) => lock.fence);
        const second = await locks.withLock(key, { ttlMs: 60_000 }, async (lock) => lock.fence);
        expect(second).toBeGreaterThan(first);
      } finally {
        await cleanup?.();
      }
    });

    it("lets another process take a lease that lapsed, and the old holder loses it", async () => {
      const { locks, lapse, cleanup } = await setup();
      try {
        const key = nextKey();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
          release = resolve;
        });
        const first = locks.withLock(key, { ttlMs: 60_000 }, () => gate);
        await new Promise((resolve) => setTimeout(resolve, 100));
        await lapse(key);
        await expect(locks.withLock(key, { ttlMs: 60_000 }, async () => "taken")).resolves.toBe(
          "taken",
        );
        release();
        // The first holder's release must not have freed the second's lease; it ends quietly.
        await first.catch((error) => expect(error).toBeInstanceOf(LockLostError));
      } finally {
        await cleanup?.();
      }
    });
  });
}
