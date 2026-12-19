import { MODEL_CREDIT_CAP_REACHED_ERROR } from "@rakazo/core";
import { describe, expect, it } from "vitest";
import type { Fixture } from "./credit-ledger-contract.js";

type WithFixture = (test: (f: Fixture & { org: string }) => Promise<void>) => Promise<void>;

/** The per-user cap behaviour of `CreditLedgerStore`; runs inside the ledger contract. */
export function describeUserCapContract(
  withFixture: WithFixture,
  expectInvariant: (f: Fixture, org: string) => Promise<void>,
) {
  describe("per-user cap", () => {
    const M = 1_000_000;
    async function funded(f: Fixture & { org: string }, micros = 10 * M) {
      await f.store.addLot({
        organizationId: f.org,
        source: `grant:${f.org}`,
        amountMicros: micros,
        expiresAt: null,
      });
      return f.org;
    }
    const reserveFor = (f: Fixture, org: string, userId: string, micros: number, callId?: string) =>
      f.store.reserve({
        organizationId: org,
        amountMicros: micros,
        callId: callId ?? `call-${org}-${Math.random()}`,
        attribution: { userId },
      });

    it("counts earlier use against a newly set cap and refuses what passes it", () =>
      withFixture(async (f) => {
        const org = await funded(f);
        const user = await f.newUser();
        expect(await f.store.userCapStatus(user)).toEqual({
          capMicros: null,
          committedMicros: 0,
          remainingMicros: null,
        });
        const call = await reserveFor(f, org, user, 3 * M);
        await f.store.settle(call.reservationId, 1.5 * M);
        expect(await f.store.setUserCap(user, 2 * M)).toEqual({
          capMicros: 2 * M,
          committedMicros: 1.5 * M,
          remainingMicros: 0.5 * M,
        });
        await expect(reserveFor(f, org, user, 0.5 * M + 1)).rejects.toThrow(
          MODEL_CREDIT_CAP_REACHED_ERROR,
        );
        await reserveFor(f, org, user, 0.5 * M);
        await expect(reserveFor(f, org, user, 1)).rejects.toThrow(MODEL_CREDIT_CAP_REACHED_ERROR);
        expect((await f.store.userCapStatus(user)).remainingMicros).toBe(0);
        await expectInvariant(f, org);
      }));

    it("lets only one of two concurrent reserves across organizations pass", () =>
      withFixture(async (f) => {
        const orgs = [await funded(f), await f.newOrganization()];
        await f.store.addLot({
          organizationId: orgs[1]!,
          source: `grant:${orgs[1]}`,
          amountMicros: 10 * M,
          expiresAt: null,
        });
        const user = await f.newUser();
        await f.store.setUserCap(user, 2 * M);
        const calls = await Promise.allSettled(
          orgs.map((org) => reserveFor(f, org, user, 1.5 * M)),
        );
        expect(calls.filter((call) => call.status === "fulfilled")).toHaveLength(1);
        const lost = calls.find((call) => call.status === "rejected") as PromiseRejectedResult;
        expect((lost.reason as Error).message).toBe(MODEL_CREDIT_CAP_REACHED_ERROR);
        expect((await f.store.userCapStatus(user)).committedMicros).toBe(1.5 * M);
        for (const org of orgs) await expectInvariant(f, org);
      }));

    it("keeps a hold, gives back an unused estimate, and replays at the cap", () =>
      withFixture(async (f) => {
        const org = await funded(f);
        const user = await f.newUser();
        await f.store.setUserCap(user, 2 * M);
        const first = await reserveFor(f, org, user, 2 * M, `replay-${org}`);
        expect(await reserveFor(f, org, user, 2 * M, `replay-${org}`)).toEqual(first);
        await f.store.settle(first.reservationId, null);
        await expect(reserveFor(f, org, user, 1)).rejects.toThrow(MODEL_CREDIT_CAP_REACHED_ERROR);
        await f.store.settle(first.reservationId, 0.25 * M);
        expect((await f.store.userCapStatus(user)).committedMicros).toBe(0.25 * M);
        await reserveFor(f, org, user, 1.75 * M);
        await expect(reserveFor(f, org, user, 1)).rejects.toThrow(MODEL_CREDIT_CAP_REACHED_ERROR);
      }));

    it("counts a higher final cost, and survives purchases, other users and removing the cap", () =>
      withFixture(async (f) => {
        const org = await funded(f);
        const [user, other] = [await f.newUser(), await f.newUser()];
        await f.store.setUserCap(user, 2 * M);
        const call = await reserveFor(f, org, user, 1 * M);
        await f.store.settle(call.reservationId, 2 * M);
        expect((await f.store.userCapStatus(user)).remainingMicros).toBe(0);
        await f.store.addLot({
          organizationId: org,
          source: `purchase:${org}`,
          amountMicros: 50 * M,
          expiresAt: null,
        });
        await expect(reserveFor(f, org, user, 1)).rejects.toThrow(MODEL_CREDIT_CAP_REACHED_ERROR);
        await reserveFor(f, org, other, 3 * M);
        expect((await f.store.userCapStatus(other)).committedMicros).toBe(3 * M);
        expect((await f.store.setUserCap(user, null)).capMicros).toBeNull();
        await reserveFor(f, org, user, 3 * M);
        expect((await f.store.userCapStatus(user)).committedMicros).toBe(5 * M);
      }));

    it("rejects a cap outside $0 to $10,000", () =>
      withFixture(async (f) => {
        const user = await f.newUser();
        await expect(f.store.setUserCap(user, -1)).rejects.toThrow("between $0 and $10,000");
        await expect(f.store.setUserCap(user, 10_000_000_001)).rejects.toThrow(
          "between $0 and $10,000",
        );
        expect((await f.store.setUserCap(user, 0)).remainingMicros).toBe(0);
      }));
  });
}
