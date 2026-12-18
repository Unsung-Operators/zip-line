import { describe, expect, it } from "vitest";
import type { AuditForwardingStore } from "../webhooks/audit-forwarding-store.js";

type Fixture = {
  /** A store whose state is empty and shared with no other fixture's. */
  store: AuditForwardingStore;
  cleanup?: () => Promise<void>;
};

const T1 = new Date("2026-10-30T12:00:00.000Z");
const T2 = new Date("2026-10-30T12:05:00.000Z");

/** The behaviour every `AuditForwardingStore` backend must have. */
export function describeAuditForwardingContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`AuditForwardingStore contract: ${name}`, () => {
    async function withStore(test: (store: AuditForwardingStore) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture.store);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("starts with no cursor, no failures and no wait", () =>
      withStore(async (store) => {
        const initial = {
          lastCreatedAt: null,
          lastEventId: null,
          failures: 0,
          nextAttemptAt: null,
        };
        expect(await store.load()).toEqual(initial);
        expect(await store.load()).toEqual(initial);
      }));

    it("records a failure without touching the cursor", () =>
      withStore(async (store) => {
        await store.recordFailure({ failures: 1, nextAttemptAt: T2 });
        expect(await store.load()).toEqual({
          lastCreatedAt: null,
          lastEventId: null,
          failures: 1,
          nextAttemptAt: T2,
        });
        await store.recordFailure({ failures: 2, nextAttemptAt: new Date(T2.getTime() + 60_000) });
        expect(await store.load()).toMatchObject({
          failures: 2,
          nextAttemptAt: new Date(T2.getTime() + 60_000),
        });
      }));

    it("moves the cursor on delivery and clears failures and the wait", () =>
      withStore(async (store) => {
        await store.recordFailure({ failures: 3, nextAttemptAt: T2 });
        await store.recordDelivered({ createdAt: T1, id: "evt-1" });
        expect(await store.load()).toEqual({
          lastCreatedAt: T1,
          lastEventId: "evt-1",
          failures: 0,
          nextAttemptAt: null,
        });
        await store.recordDelivered({ createdAt: T2, id: "evt-2" });
        expect(await store.load()).toMatchObject({ lastCreatedAt: T2, lastEventId: "evt-2" });
      }));

    it("keeps the delivered cursor through a later failure", () =>
      withStore(async (store) => {
        await store.recordDelivered({ createdAt: T1, id: "evt-1" });
        await store.recordFailure({ failures: 1, nextAttemptAt: T2 });
        expect(await store.load()).toEqual({
          lastCreatedAt: T1,
          lastEventId: "evt-1",
          failures: 1,
          nextAttemptAt: T2,
        });
      }));

    it("keeps the state of separate stores apart", async () => {
      const a = await setup();
      const b = await setup();
      try {
        await a.store.recordDelivered({ createdAt: T1, id: "evt-1" });
        expect(await b.store.load()).toMatchObject({ lastCreatedAt: null, lastEventId: null });
      } finally {
        await a.cleanup?.();
        await b.cleanup?.();
      }
    });
  });
}
