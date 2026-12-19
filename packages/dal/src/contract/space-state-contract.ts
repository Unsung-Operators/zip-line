import { describe, expect, it } from "vitest";
import type { SpaceStateStore } from "../spaces/space-state-store.js";

type Fixture = {
  store: SpaceStateStore;
  /** Three Spaces that exist, and the id of one that does not. */
  spaces: [string, string, string];
  missingSpaceId: string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `SpaceStateStore` backend must have. */
export function describeSpaceStateContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`SpaceStateStore contract: ${name}`, () => {
    async function withSpaces(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("reports only the paused Spaces of the ones asked about", () =>
      withSpaces(async ({ store, spaces: [a, b, c], missingSpaceId }) => {
        await expect(store.pausedSpaces([a, b, c, missingSpaceId])).resolves.toEqual(new Set());
        await store.setPaused(b, true);
        await expect(store.pausedSpaces([a, b, c, missingSpaceId])).resolves.toEqual(new Set([b]));
        await expect(store.pausedSpaces([a, c])).resolves.toEqual(new Set());
        await expect(store.pausedSpaces([])).resolves.toEqual(new Set());
      }));

    it("resumes a Space, and pausing twice or resuming an unpaused Space is harmless", () =>
      withSpaces(async ({ store, spaces: [a, b] }) => {
        await store.setPaused(a, true);
        await store.setPaused(a, true);
        await store.setPaused(b, false);
        await expect(store.pausedSpaces([a, b])).resolves.toEqual(new Set([a]));
        await store.setPaused(a, false);
        await expect(store.pausedSpaces([a, b])).resolves.toEqual(new Set());
      }));

    it("handles more Spaces than one batch read holds", () =>
      withSpaces(async ({ store, spaces: [a] }) => {
        const many = Array.from({ length: 230 }, (_, i) => `absent-${i}-${a}`);
        await store.setPaused(a, true);
        await expect(
          store.pausedSpaces([...many.slice(0, 115), a, ...many.slice(115)]),
        ).resolves.toEqual(new Set([a]));
      }));
  });
}
