import { describe, expect, it } from "vitest";
import type { CreditLedgerStore } from "../billing/credit-ledger-store.js";
import {
  CreditLedgerFragmentedError,
  CreditsExhaustedError,
  syncCreditPurchasesOnLedger,
} from "../billing/credit-ledger-store.js";
import { describeUserCapContract } from "./credit-cap-contract.js";

export type Fixture = {
  store: CreditLedgerStore;
  /** A fresh user id, unique per call (the user a per-user cap belongs to). */
  newUser: () => Promise<string>;
  /** A fresh organization id, unique per call. */
  newOrganization: () => Promise<string>;
  /** The wallet balance of the organization (0 without a wallet). */
  balance: (organizationId: string) => Promise<number>;
  /**
   * The number of lots a single reserve can span, when the backend has a limit (DynamoDB: one
   * transaction); null when it has none. The only declared difference between backends.
   */
  reserveLotLimit: number | null;
  cleanup?: () => Promise<void>;
};

const HOUR = 3_600_000;
const pause = (ms = 5) => new Promise((resolve) => setTimeout(resolve, ms));

/** The behaviour every `CreditLedgerStore` backend must have. */
export function describeCreditLedgerContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`CreditLedgerStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture & { org: string }) => Promise<void>) {
      const fixture = await setup();
      try {
        await test({ ...fixture, org: await fixture.newOrganization() });
      } finally {
        await fixture.cleanup?.();
      }
    }

    /** The wallet balance always equals the sum of the open lots. */
    async function expectInvariant(f: Fixture, org: string) {
      const lots = await f.store.listLots(org);
      const open = lots.reduce((sum, lot) => sum + lot.availableMicros, 0);
      expect(await f.balance(org)).toBe(open);
      for (const lot of lots)
        expect(lot.availableMicros + lot.usedMicros + lot.expiredMicros).toBe(lot.amountMicros);
    }

    const lotOf = async (f: Fixture, org: string, lotId: string) => {
      const lot = (await f.store.listLots(org)).find((candidate) => candidate.id === lotId);
      if (!lot) throw new Error(`no lot ${lotId}`);
      return lot;
    };

    it("reserves from the earliest-expiring lot first, then by creation", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const now = Date.now();
        const later = await store.addLot({
          organizationId: org,
          source: `grant:${org}:later`,
          amountMicros: 100,
          expiresAt: new Date(now + 2 * HOUR),
        });
        await pause();
        const never = await store.addLot({
          organizationId: org,
          source: `grant:${org}:never`,
          amountMicros: 100,
          expiresAt: null,
        });
        await pause();
        const soon = await store.addLot({
          organizationId: org,
          source: `grant:${org}:soon`,
          amountMicros: 100,
          expiresAt: new Date(now + HOUR),
        });
        await pause();
        const soonToo = await store.addLot({
          organizationId: org,
          source: `grant:${org}:soon-too`,
          amountMicros: 100,
          expiresAt: new Date(now + HOUR),
        });
        expect(await f.balance(org)).toBe(400);

        await store.reserve({ organizationId: org, amountMicros: 250, callId: `call-${org}` });

        expect((await lotOf(f, org, soon.lotId)).usedMicros).toBe(100);
        expect((await lotOf(f, org, soonToo.lotId)).usedMicros).toBe(100);
        expect((await lotOf(f, org, later.lotId)).usedMicros).toBe(50);
        expect((await lotOf(f, org, never.lotId)).usedMicros).toBe(0);
        expect(await f.balance(org)).toBe(150);
        // listLots is the allocation order.
        expect((await store.listLots(org)).map((lot) => lot.id)).toEqual([
          soon.lotId,
          soonToo.lotId,
          later.lotId,
          never.lotId,
        ]);
        await expectInvariant(f, org);
      }));

    it("refuses a short balance and changes nothing", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 100,
          expiresAt: null,
        });
        const entries = (await store.listEntries(org)).length;
        await expect(
          store.reserve({ organizationId: org, amountMicros: 101, callId: `call-${org}` }),
        ).rejects.toBeInstanceOf(CreditsExhaustedError);
        expect(await f.balance(org)).toBe(100);
        expect((await store.listEntries(org)).length).toBe(entries);
        expect((await store.listLots(org))[0]).toMatchObject({
          availableMicros: 100,
          usedMicros: 0,
        });
        // An organization with no wallet at all is just as exhausted.
        const empty = await f.newOrganization();
        await expect(
          store.reserve({ organizationId: empty, amountMicros: 1, callId: `call-${empty}` }),
        ).rejects.toBeInstanceOf(CreditsExhaustedError);
        await expectInvariant(f, org);
      }));

    it("does not reserve lapsed credits", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 100,
          expiresAt: new Date(Date.now() + HOUR),
        });
        await expect(
          store.reserve({
            organizationId: org,
            amountMicros: 10,
            callId: `call-${org}`,
            now: new Date(Date.now() + 2 * HOUR),
          }),
        ).rejects.toBeInstanceOf(CreditsExhaustedError);
      }));

    it("reserves once per call id and rejects a changed call", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        const callId = `call-${org}`;
        const attribution = {
          userId: "user-1",
          spaceId: "space-1",
          provider: "p",
          model: "m",
          usage: { tokens: 3 },
        };
        const first = await store.reserve({
          organizationId: org,
          amountMicros: 300,
          callId,
          attribution,
        });
        const again = await store.reserve({
          organizationId: org,
          amountMicros: 300,
          callId,
          attribution,
        });
        expect(again.reservationId).toBe(first.reservationId);
        expect(await f.balance(org)).toBe(700);

        await expect(
          store.reserve({
            organizationId: org,
            amountMicros: 300,
            callId,
            attribution: { ...attribution, userId: "user-2" },
          }),
        ).rejects.toThrow("Model call attribution changed");
        await expect(
          store.reserve({
            organizationId: org,
            amountMicros: 300,
            callId,
            attribution: { ...attribution, usage: { tokens: 4 } },
          }),
        ).rejects.toThrow("Model call funding snapshot changed");

        const other = await f.newOrganization();
        await store.addLot({
          organizationId: other,
          source: `grant:${other}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        await expect(
          store.reserve({ organizationId: other, amountMicros: 1, callId }),
        ).rejects.toThrow("belongs to another account");

        expect(await store.getEntry(first.reservationId)).toMatchObject({
          organizationId: org,
          callId,
          pending: true,
          amountMicros: -300,
          source: `call:${callId}`,
          attribution: { userId: "user-1", spaceId: "space-1", provider: "p", model: "m" },
        });
        expect(await f.balance(org)).toBe(700);
        await expectInvariant(f, org);
      }));

    it("settles a lower cost back to the lots that funded it, newest allocation first", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const soon = await store.addLot({
          organizationId: org,
          source: `grant:${org}:soon`,
          amountMicros: 100,
          expiresAt: new Date(Date.now() + HOUR),
        });
        await pause();
        const never = await store.addLot({
          organizationId: org,
          source: `grant:${org}:never`,
          amountMicros: 500,
          expiresAt: null,
        });
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 300,
          callId: `call-${org}`,
        });
        expect(await f.balance(org)).toBe(300);

        await store.settle(reservationId, 150);
        expect((await lotOf(f, org, never.lotId)).usedMicros).toBe(50);
        expect((await lotOf(f, org, soon.lotId)).usedMicros).toBe(100);
        expect(await f.balance(org)).toBe(450);
        expect(await store.getEntry(reservationId)).toMatchObject({
          pending: false,
          amountMicros: -150,
        });

        // Settling again is a no-op, and so is a different cost without `reconcile`.
        await store.settle(reservationId, 150);
        await store.settle(reservationId, 10);
        expect(await f.balance(org)).toBe(450);
        expect(await store.getEntry(reservationId)).toMatchObject({ amountMicros: -150 });
        await expectInvariant(f, org);

        // A reconciliation may change a settled cost.
        await store.settle(reservationId, 200, { reconcile: true });
        expect(await store.getEntry(reservationId)).toMatchObject({ amountMicros: -200 });
        expect(await f.balance(org)).toBe(400);
        await expectInvariant(f, org);
      }));

    it("settles a higher cost by taking more, and keeps a hold without a cost", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        const held = await store.reserve({
          organizationId: org,
          amountMicros: 100,
          callId: `held-${org}`,
        });
        await store.settle(held.reservationId, null);
        expect(await store.getEntry(held.reservationId)).toMatchObject({
          pending: true,
          amountMicros: -100,
        });
        expect(await f.balance(org)).toBe(900);

        await store.settle(held.reservationId, 250);
        expect(await store.getEntry(held.reservationId)).toMatchObject({
          pending: false,
          amountMicros: -250,
        });
        expect(await f.balance(org)).toBe(750);
        await store.settle("no-such-reservation", 1);
        await expectInvariant(f, org);
      }));

    it("does not return expired value to a lapsed lot", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const soon = await store.addLot({
          organizationId: org,
          source: `grant:${org}:soon`,
          amountMicros: 100,
          expiresAt: new Date(Date.now() + HOUR),
        });
        await pause();
        const never = await store.addLot({
          organizationId: org,
          source: `grant:${org}:never`,
          amountMicros: 100,
          expiresAt: null,
        });
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 150,
          callId: `call-${org}`,
        });
        expect(await f.balance(org)).toBe(50);

        await store.settle(reservationId, 0, { now: new Date(Date.now() + 2 * HOUR) });
        expect(await lotOf(f, org, soon.lotId)).toMatchObject({
          availableMicros: 0,
          expiredMicros: 100,
          usedMicros: 0,
        });
        expect(await lotOf(f, org, never.lotId)).toMatchObject({
          availableMicros: 100,
          usedMicros: 0,
        });
        expect(await f.balance(org)).toBe(100);
        await expectInvariant(f, org);
      }));

    it("adds a lot once per source", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const input = {
          organizationId: org,
          source: `purchase:${org}`,
          amountMicros: 500,
          expiresAt: null,
        };
        const first = await store.addLot(input);
        const again = await store.addLot(input);
        expect(again.lotId).toBe(first.lotId);
        expect(await f.balance(org)).toBe(500);
        expect(await store.listLots(org)).toHaveLength(1);
        expect(await store.getEntry(first.lotId)).toMatchObject({
          organizationId: org,
          source: `purchase:${org}`,
          amountMicros: 500,
          pending: false,
        });
        const other = await f.newOrganization();
        await expect(store.addLot({ ...input, organizationId: other })).rejects.toThrow(
          "belongs to another account",
        );
        await expect(
          store.addLot({ ...input, source: `x:${org}`, amountMicros: 0 }),
        ).rejects.toThrow();
        await expectInvariant(f, org);
      }));

    it("expires due lots and leaves the others", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const now = Date.now();
        const due = await store.addLot({
          organizationId: org,
          source: `grant:${org}:due`,
          amountMicros: 100,
          expiresAt: new Date(now + HOUR),
        });
        const later = await store.addLot({
          organizationId: org,
          source: `grant:${org}:later`,
          amountMicros: 100,
          expiresAt: new Date(now + 3 * HOUR),
        });
        const never = await store.addLot({
          organizationId: org,
          source: `grant:${org}:never`,
          amountMicros: 100,
          expiresAt: null,
        });
        // The soonest lot funds a call first, so only its remainder can expire.
        await store.reserve({ organizationId: org, amountMicros: 30, callId: `call-${org}` });

        const expiry = new Date(now + 2 * HOUR);
        expect(await store.expire(org, expiry)).toEqual({ expiredMicros: 70 });
        expect(await lotOf(f, org, due.lotId)).toMatchObject({
          availableMicros: 0,
          expiredMicros: 70,
          usedMicros: 30,
        });
        expect(await lotOf(f, org, later.lotId).then((l) => l.availableMicros)).toBe(100);
        expect(await lotOf(f, org, never.lotId).then((l) => l.availableMicros)).toBe(100);
        expect(await f.balance(org)).toBe(200);
        expect(await store.expire(org, expiry)).toEqual({ expiredMicros: 0 });

        const entries = await store.listEntries(org);
        expect(entries.find((e) => e.source === `expiry:${due.lotId}`)?.amountMicros).toBe(-70);
        await expectInvariant(f, org);
      }));

    it("lists entries newest first, with a limit and a cursor", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        await pause();
        const first = await store.reserve({
          organizationId: org,
          amountMicros: 10,
          callId: `a-${org}`,
        });
        await pause();
        const second = await store.reserve({
          organizationId: org,
          amountMicros: 20,
          callId: `b-${org}`,
        });
        const all = await store.listEntries(org);
        expect(all.map((e) => e.id).slice(0, 2)).toEqual([
          second.reservationId,
          first.reservationId,
        ]);
        expect(all).toHaveLength(3);
        expect(await store.listEntries(org, { limit: 1 })).toHaveLength(1);
        const older = await store.listEntries(org, { before: all[0]!.createdAt });
        expect(older.map((e) => e.id)).not.toContain(second.reservationId);
        expect(older.map((e) => e.id)).toContain(first.reservationId);
      }));

    it("never overspends under parallel reserves", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}:a`,
          amountMicros: 600,
          expiresAt: new Date(Date.now() + HOUR),
        });
        await store.addLot({
          organizationId: org,
          source: `grant:${org}:b`,
          amountMicros: 400,
          expiresAt: null,
        });
        const results = await Promise.allSettled(
          Array.from({ length: 8 }, (_, i) =>
            store.reserve({ organizationId: org, amountMicros: 300, callId: `race-${org}-${i}` }),
          ),
        );
        const ok = results.filter((r) => r.status === "fulfilled");
        expect(ok).toHaveLength(3);
        for (const r of results)
          if (r.status === "rejected") expect(r.reason).toBeInstanceOf(CreditsExhaustedError);
        expect(await f.balance(org)).toBe(100);
        await expectInvariant(f, org);
      }));

    it("keeps the balance exact when a reserve races an expiry", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const now = Date.now();
        const lot = await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 500,
          expiresAt: new Date(now + HOUR),
        });
        const [reserved] = await Promise.allSettled([
          store.reserve({
            organizationId: org,
            amountMicros: 200,
            callId: `call-${org}`,
            now: new Date(now),
          }),
          store.expire(org, new Date(now + 2 * HOUR)),
        ]);
        if (reserved.status === "rejected")
          expect(reserved.reason).toBeInstanceOf(CreditsExhaustedError);
        const after = await lotOf(f, org, lot.lotId);
        expect(after.availableMicros).toBe(0);
        expect(after.usedMicros + after.expiredMicros).toBe(500);
        expect(await f.balance(org)).toBe(0);
        await expectInvariant(f, org);
      }));

    it("handles a reservation spanning many lots as its backend allows", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const count = (f.reserveLotLimit ?? 40) + 1;
        for (let i = 0; i < count; i++)
          await store.addLot({
            organizationId: org,
            source: `grant:${org}:${i}`,
            amountMicros: 1,
            expiresAt: null,
          });
        const reserve = store.reserve({
          organizationId: org,
          amountMicros: count,
          callId: `call-${org}`,
        });
        if (f.reserveLotLimit === null) {
          await reserve;
          expect(await f.balance(org)).toBe(0);
        } else {
          await expect(reserve).rejects.toBeInstanceOf(CreditLedgerFragmentedError);
          // Nothing was written, and a smaller reservation still works.
          expect(await f.balance(org)).toBe(count);
          await store.reserve({
            organizationId: org,
            amountMicros: f.reserveLotLimit,
            callId: `small-${org}`,
          });
          expect(await f.balance(org)).toBe(1);
        }
        await expectInvariant(f, org);
      }));

    it("finds a reservation by call and keeps receipts and reconciliation on it", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        const callId = `call-${org}`;
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 300,
          callId,
          attribution: { userId: "u1", provider: "p", model: "m" },
        });
        const found = await store.getEntryByCall(callId);
        expect(found?.id).toBe(reservationId);
        expect(found).toMatchObject({
          pending: true,
          providerRequestId: null,
          reconciliationState: "pending",
        });
        expect(await store.getEntryByCall(`other-${org}`)).toBeNull();

        await store.recordReceipt(reservationId, { costUsd: 0.0002 }, "req-1");
        await store.setProviderRequestId(reservationId, "req-2");
        const receipt = await store.getEntry(reservationId);
        expect(receipt?.providerRequestId).toBe("req-1");
        expect(receipt?.attribution.usage).toEqual({ costUsd: 0.0002 });

        await store.settle(reservationId, 200);
        // A settled reservation keeps its record: a late receipt changes nothing.
        await store.recordReceipt(reservationId, { costUsd: 9 }, "req-3");
        const settled = await store.getEntry(reservationId);
        expect(settled?.providerRequestId).toBe("req-1");
        expect(settled?.attribution.usage).toEqual({ costUsd: 0.0002 });

        await store.setReconciliation(reservationId, {
          state: "complete",
          nextReconcileAt: null,
        });
        expect((await store.getEntry(reservationId))?.reconciliationState).toBe("complete");
        // Bookkeeping never touches the money.
        expect(await f.balance(org)).toBe(800);
        await expectInvariant(f, org);
      }));

    it("sets a provider request id only when there is none", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 100,
          expiresAt: null,
        });
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 10,
          callId: `call-${org}`,
        });
        await store.setProviderRequestId(reservationId, "first");
        await store.setProviderRequestId(reservationId, "second");
        expect((await store.getEntry(reservationId))?.providerRequestId).toBe("first");
      }));

    it("finds the lot a source created, only for its own organization", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const other = await f.newOrganization();
        const { lotId } = await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 100,
          expiresAt: null,
        });
        expect((await store.lotOfSource(org, `grant:${org}`))?.id).toBe(lotId);
        expect(await store.lotOfSource(org, `grant:none-${org}`)).toBeNull();
        expect(await store.lotOfSource(other, `grant:${org}`)).toBeNull();
      }));
    it("lists and claims the calls the reconciler is due to look at", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        const callId = `call-${org}`;
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 100,
          callId,
        });
        const mine = async (at: Date) =>
          (await store.listDueReconciliations(at, 1_000)).filter(
            (entry) => entry.organizationId === org,
          );
        // A new reservation is looked at after five minutes, not before.
        expect(await mine(new Date())).toEqual([]);
        const due = new Date(Date.now() + 6 * 60_000);
        const [entry] = await mine(due);
        expect(entry).toMatchObject({
          id: reservationId,
          callId,
          reconciliationState: "pending",
          reconciliationAttempts: 0,
        });
        expect(entry!.nextReconcileAt!.getTime()).toBeGreaterThan(Date.now());

        // One claim wins; a stale revision loses and the call leaves the list until its next look.
        const until = new Date(due.getTime() + 120_000);
        expect(await store.claimReconciliation(entry!, until)).toBe(true);
        expect(await store.claimReconciliation(entry!, until)).toBe(false);
        expect(await mine(due)).toEqual([]);
        const [again] = await mine(new Date(until.getTime() + 1));
        expect(again).toMatchObject({ id: reservationId, reconciliationAttempts: 1 });
        expect(again!.nextReconcileAt!.getTime()).toBe(until.getTime());

        // Review is final: the call is neither listed nor claimed, and a late write cannot undo it.
        await store.setReconciliation(reservationId, {
          state: "needs_review",
          nextReconcileAt: null,
        });
        await store.setReconciliation(reservationId, {
          state: "complete",
          nextReconcileAt: null,
          onlyIfPending: true,
        });
        expect((await store.getEntry(reservationId))?.reconciliationState).toBe("needs_review");
        expect(await mine(new Date(until.getTime() + 3_600_000))).toEqual([]);
        expect(await store.claimReconciliation(again!, until)).toBe(false);
        // Bookkeeping never touches the money.
        expect(await f.balance(org)).toBe(900);
        await expectInvariant(f, org);
      }));

    it("keeps a call listed when its next look moves, and drops it once complete", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 1_000,
          expiresAt: null,
        });
        const { reservationId } = await store.reserve({
          organizationId: org,
          amountMicros: 100,
          callId: `call-${org}`,
        });
        const soon = new Date(Date.now() + 1_000);
        await store.setReconciliation(reservationId, { state: "pending", nextReconcileAt: soon });
        const at = new Date(soon.getTime() + 1);
        const listed = (await store.listDueReconciliations(at, 1_000)).filter(
          (entry) => entry.organizationId === org,
        );
        expect(listed.map((entry) => entry.id)).toEqual([reservationId]);
        await store.setReconciliation(reservationId, { state: "complete", nextReconcileAt: null });
        const after = (await store.listDueReconciliations(at, 1_000)).filter(
          (entry) => entry.organizationId === org,
        );
        expect(after).toEqual([]);
      }));

    it("lists organizations with a lot past its expiry until it is expired or spent", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const now = Date.now();
        await store.addLot({
          organizationId: org,
          source: `grant:${org}:soon`,
          amountMicros: 100,
          expiresAt: new Date(now + HOUR),
        });
        await store.addLot({
          organizationId: org,
          source: `grant:${org}:never`,
          amountMicros: 100,
          expiresAt: null,
        });
        const listed = async (at: Date) =>
          (await store.listOrganizationsWithDueLots(at, 1_000)).includes(org);
        expect(await listed(new Date(now))).toBe(false);
        const later = new Date(now + 2 * HOUR);
        expect(await listed(later)).toBe(true);
        await store.expire(org, later);
        expect(await listed(later)).toBe(false);
        expect(await f.balance(org)).toBe(100);
        await expectInvariant(f, org);
      }));

    it("stops listing a lot once a call spends all of it", () =>
      withFixture(async (f) => {
        const { store, org } = f;
        const now = Date.now();
        await store.addLot({
          organizationId: org,
          source: `grant:${org}`,
          amountMicros: 100,
          expiresAt: new Date(now + HOUR),
        });
        await store.reserve({ organizationId: org, amountMicros: 100, callId: `call-${org}` });
        expect(
          (await store.listOrganizationsWithDueLots(new Date(now + 2 * HOUR), 1_000)).includes(org),
        ).toBe(false);
      }));

    describe("credit purchases", () => {
      const CENT = 10_000;
      const purchase = (org: string, cents: number, extra: Record<string, unknown> = {}) => ({
        id: `pay_${org}`,
        amountCents: cents,
        ...extra,
      });
      const purchaseLot = async (f: Fixture & { org: string }, id = `pay_${f.org}`) => {
        const lot = await f.store.lotOfSource(f.org, `purchase:${id}`);
        if (!lot) throw new Error("no purchase lot");
        return lot;
      };

      it("grants a payment once and ignores its replay", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const expiresAt = new Date(Date.now() + 2 * HOUR).toISOString();
          expect(await store.reconcilePurchase(org, purchase(org, 100, { expiresAt }))).toEqual({
            grantedMicros: 100 * CENT,
          });
          expect(await store.reconcilePurchase(org, purchase(org, 100, { expiresAt }))).toEqual({
            grantedMicros: 0,
          });
          const lot = await purchaseLot(f);
          expect(lot.amountMicros).toBe(100 * CENT);
          expect(lot.expiresAt?.toISOString()).toBe(expiresAt);
          expect(await f.balance(org)).toBe(100 * CENT);
          expect(await store.listLots(org)).toHaveLength(1);
          await expectInvariant(f, org);
        }));

      it("grants nothing for a free payment and rejects an invalid one", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          expect(await store.reconcilePurchase(org, purchase(org, 0))).toEqual({
            grantedMicros: 0,
          });
          expect(await store.lotOfSource(org, `purchase:pay_${org}`)).toBeNull();
          for (const bad of [
            purchase(org, -1),
            purchase(org, 1.5),
            purchase(org, 100, { disputedCents: -1 }),
            purchase(org, 100, { expiresAt: "not a date" }),
          ])
            await expect(store.reconcilePurchase(org, bad)).rejects.toThrow();
          expect(await f.balance(org)).toBe(0);
        }));

      it("keeps a purchase of another organization apart", () =>
        withFixture(async (f) => {
          const other = await f.newOrganization();
          await f.store.reconcilePurchase(f.org, purchase(f.org, 100));
          await expect(
            f.store.reconcilePurchase(other, { id: `pay_${f.org}`, amountCents: 100 }),
          ).rejects.toThrow(/another account/);
        }));

      it("lowers a refunded payment for good", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          await store.reconcilePurchase(org, purchase(org, 100));
          await store.reconcilePurchase(org, purchase(org, 40));
          expect((await purchaseLot(f)).amountMicros).toBe(40 * CENT);
          expect(await f.balance(org)).toBe(40 * CENT);
          // A reading that lists the full amount again cannot raise it.
          await store.reconcilePurchase(org, purchase(org, 100));
          expect((await purchaseLot(f)).amountMicros).toBe(40 * CENT);
          await expectInvariant(f, org);
        }));

      it("holds a disputed part and gives it back when the dispute is won", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          await store.reconcilePurchase(org, purchase(org, 100));
          await store.reconcilePurchase(org, purchase(org, 100, { disputedCents: 30 }));
          expect((await purchaseLot(f)).amountMicros).toBe(70 * CENT);
          expect(await f.balance(org)).toBe(70 * CENT);
          const entry = (await store.listEntries(org)).find(
            (candidate) => candidate.source === `purchase:pay_${org}`,
          );
          expect(entry?.disputedMicros).toBe(30 * CENT);
          await store.reconcilePurchase(org, purchase(org, 100));
          expect((await purchaseLot(f)).amountMicros).toBe(100 * CENT);
          expect(await f.balance(org)).toBe(100 * CENT);
          await expectInvariant(f, org);
        }));

      it("loses a disputed part for good when the dispute is lost", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          await store.reconcilePurchase(org, purchase(org, 100));
          await store.reconcilePurchase(org, purchase(org, 100, { disputedCents: 30 }));
          await store.reconcilePurchase(org, purchase(org, 70));
          await store.reconcilePurchase(org, purchase(org, 100));
          expect((await purchaseLot(f)).amountMicros).toBe(70 * CENT);
          expect(await f.balance(org)).toBe(70 * CENT);
          await expectInvariant(f, org);
        }));

      it("charges a cut that spent value to other lots, and returns it when the dispute is won", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const now = Date.now();
          const reserve = (callId: string, amountMicros: number) =>
            store.reserve({ organizationId: org, amountMicros, callId });
          // The purchase expires first, so a reservation spends it before the grant.
          await store.reconcilePurchase(
            org,
            purchase(org, 100, { expiresAt: new Date(now + HOUR).toISOString() }),
          );
          await store.addLot({
            organizationId: org,
            source: `grant:${org}`,
            amountMicros: 500_000,
            expiresAt: new Date(now + 3 * HOUR),
          });
          await reserve(`spend-${org}`, 900_000);
          expect((await purchaseLot(f)).usedMicros).toBe(900_000);
          // The dispute cuts 60 cents; the purchase had spent 90 of its 100.
          await store.reconcilePurchase(org, purchase(org, 100, { disputedCents: 60 }));
          const cut = await purchaseLot(f);
          expect(cut.amountMicros).toBe(400_000);
          expect(cut.availableMicros).toBe(0);
          // The cut lot owes 500,000 (used beyond its amount): the grant paid it, so nothing is left.
          expect(await f.balance(org)).toBe(
            (await store.listLots(org)).reduce((sum, lot) => sum + lot.availableMicros, 0),
          );
          await store.reconcilePurchase(org, purchase(org, 100));
          const won = await purchaseLot(f);
          expect(won.amountMicros).toBe(1_000_000);
          expect(await f.balance(org)).toBe(600_000);
          await expectInvariant(f, org);
        }));

      it("expires a payment whose period already ended", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          await store.reconcilePurchase(
            org,
            purchase(org, 100, { expiresAt: new Date(Date.now() - HOUR).toISOString() }),
          );
          const lot = await purchaseLot(f);
          expect(lot.availableMicros).toBe(0);
          expect(lot.expiredMicros).toBe(100 * CENT);
          expect(await f.balance(org)).toBe(0);
          await expectInvariant(f, org);
        }));

      it("gives a payment first granted without a period its expiry from a later sync", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const expiresAt = new Date(Date.now() + HOUR).toISOString();
          await store.reconcilePurchase(org, purchase(org, 100));
          expect((await purchaseLot(f)).expiresAt).toBeNull();
          // Nothing new is granted, but the period is recorded and the credits now lapse.
          expect(await store.reconcilePurchase(org, purchase(org, 100, { expiresAt }))).toEqual({
            grantedMicros: 0,
          });
          const lot = await purchaseLot(f);
          expect(lot.expiresAt?.toISOString()).toBe(expiresAt);
          expect(lot.availableMicros).toBe(100 * CENT);
          expect(await f.balance(org)).toBe(100 * CENT);
          // A replay changes nothing, and the sweep finds the lot though its key never changed.
          expect(await store.reconcilePurchase(org, purchase(org, 100, { expiresAt }))).toEqual({
            grantedMicros: 0,
          });
          expect(await store.expire(org, new Date(Date.now() + HOUR / 2))).toEqual({
            expiredMicros: 0,
          });
          expect(await store.expire(org, new Date(Date.now() + 2 * HOUR))).toEqual({
            expiredMicros: 100 * CENT,
          });
          expect(await f.balance(org)).toBe(0);
          expect((await purchaseLot(f)).expiredMicros).toBe(100 * CENT);
          await expectInvariant(f, org);
        }));

      it("expires at once a payment whose later-synced period already ended", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          await store.reconcilePurchase(org, purchase(org, 100));
          await store.reconcilePurchase(
            org,
            purchase(org, 100, { expiresAt: new Date(Date.now() - HOUR).toISOString() }),
          );
          const lot = await purchaseLot(f);
          expect(lot.availableMicros).toBe(0);
          expect(lot.expiredMicros).toBe(100 * CENT);
          expect(await f.balance(org)).toBe(0);
          await expectInvariant(f, org);
        }));

      it("grants once under parallel reconciles", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const results = await Promise.all(
            Array.from({ length: 6 }, () => store.reconcilePurchase(org, purchase(org, 100))),
          );
          expect(results.filter((result) => result.grantedMicros > 0)).toHaveLength(1);
          expect(await f.balance(org)).toBe(100 * CENT);
          expect(await store.listLots(org)).toHaveLength(1);
          await expectInvariant(f, org);
        }));

      it("skips a read older than the one that changed the purchase", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const { read: older } = await store.beginPurchaseRead(org);
          const { read: newer } = await store.beginPurchaseRead(org);
          expect(newer).toBeGreaterThan(older);
          // The newer read saw a dispute; the older one, finishing late, still lists it whole.
          await store.reconcilePurchase(org, purchase(org, 100), { read: newer });
          await store.reconcilePurchase(org, purchase(org, 100, { disputedCents: 30 }), {
            read: newer,
          });
          await store.reconcilePurchase(org, purchase(org, 100), { read: older });
          expect((await purchaseLot(f)).amountMicros).toBe(70 * CENT);
          await expectInvariant(f, org);
        }));

      it("skips reads before one that finished, and still applies a newer one", () =>
        withFixture(async (f) => {
          const { store, org } = f;
          const { read: first } = await store.beginPurchaseRead(org);
          const { read: second } = await store.beginPurchaseRead(org);
          await store.finishPurchaseRead(org, second);
          expect(await store.reconcilePurchase(org, purchase(org, 100), { read: first })).toEqual({
            grantedMicros: 0,
          });
          expect(await store.lotOfSource(org, `purchase:pay_${org}`)).toBeNull();
          const { read: third } = await store.beginPurchaseRead(org);
          expect(
            (await store.reconcilePurchase(org, purchase(org, 100), { read: third })).grantedMicros,
          ).toBe(100 * CENT);
        }));

      it("syncs every listed payment and reports whether one was new", async () => {
        const f = await setup();
        try {
          const org = await f.newOrganization();
          const list = [
            { id: `a_${org}`, amountCents: 100 },
            { id: `b_${org}`, amountCents: 50 },
          ];
          expect(await syncCreditPurchasesOnLedger(f.store, org, async () => list)).toBe(true);
          expect(await syncCreditPurchasesOnLedger(f.store, org, async () => list)).toBe(false);
          expect(await f.balance(org)).toBe(150 * CENT);
        } finally {
          await f.cleanup?.();
        }
      });
    });
    describeUserCapContract(withFixture, expectInvariant);
  });
}
