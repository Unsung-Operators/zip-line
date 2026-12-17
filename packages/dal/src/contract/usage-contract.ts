import { describe, expect, it } from "vitest";
import type { UsageEntry, UsageStore } from "../usage/usage-store.js";

type Fixture = {
  store: UsageStore;
  /** Two scopes in different spaces, plus a second user in the first space. */
  scope: { spaceId: string; userId: string };
  otherSpace: { spaceId: string; userId: string };
  otherUser: { spaceId: string; userId: string };
  /** A fresh provider call id, unique per call. */
  callId: () => string;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `UsageStore` backend must have: history, idempotence, totals, isolation. */
export function describeUsageContract(name: string, setup: () => Promise<Fixture>, enabled = true) {
  describe.skipIf(!enabled)(`UsageStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const entry = (
      who: { spaceId: string; userId: string },
      over: Partial<UsageEntry> = {},
    ): UsageEntry => ({
      fundingSource: "customer",
      provider: "anthropic",
      model: "claude",
      operationKind: "answer",
      inputTokens: 10,
      outputTokens: 5,
      totalTokens: 15,
      costUsd: 0.5,
      ...who,
      ...over,
    });
    const customer = (who: { spaceId: string; userId: string }) => ({
      ...who,
      fundingSource: "customer" as const,
    });

    it("lists the newest records first, up to the limit", () =>
      withFixture(async ({ store, scope }) => {
        const base = Date.now() - 10_000;
        for (const [i, kind] of ["a", "b", "c"].entries())
          await store.append(
            entry(scope, { operationId: kind, createdAt: new Date(base + i * 1000) }),
          );
        const rows = await store.listRecent(customer(scope), 2);
        expect(rows.map((r) => r.operationId)).toEqual(["c", "b"]);
        expect(rows[0]).toMatchObject({
          provider: "anthropic",
          model: "claude",
          inputTokens: 10,
          costUsd: 0.5,
          botId: null,
          cacheReadTokens: null,
        });
        expect(rows[0]?.createdAt).toBeInstanceOf(Date);
      }));

    it("records a provider call once", () =>
      withFixture(async ({ store, scope, callId }) => {
        const call = callId();
        await expect(store.append(entry(scope, { callId: call }))).resolves.toBe(true);
        await expect(store.append(entry(scope, { callId: call }))).resolves.toBe(false);
        expect(await store.listRecent(customer(scope), 10)).toHaveLength(1);
        expect((await store.summarize(customer(scope))).total.calls).toBe(1);
      }));

    it("totals figures, models and distinct runs", () =>
      withFixture(async ({ store, scope }) => {
        await store.append(entry(scope, { runId: "r1", parentRunId: "r1" }));
        await store.append(entry(scope, { runId: "r2", parentRunId: "r1", costUsd: 0.25 }));
        await store.append(
          entry(scope, { runId: "r3", parentRunId: "r3", model: "haiku", costUsd: null }),
        );
        await store.append(entry(scope, { runId: null, parentRunId: null }));
        const summary = await store.summarize(customer(scope));
        expect(summary.total.calls).toBe(4);
        expect(summary.total.sums.inputTokens).toBe(40);
        expect(summary.total.counts.costUsd).toBe(3);
        expect(summary.total.sums.costUsd).toBeCloseTo(1.25);
        expect(summary.runs).toBe(2);
        const haiku = summary.models.find((m) => m.model === "haiku");
        expect(haiku).toMatchObject({ provider: "anthropic", calls: 1 });
        expect(haiku?.counts.costUsd).toBe(0);
        expect(summary.models.map((m) => m.model).sort()).toEqual(["claude", "haiku"]);
      }));

    it("counts media calls and those without a known cost", () =>
      withFixture(async ({ store, scope }) => {
        await store.append(
          entry(scope, {
            operationKind: "image",
            model: "img",
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            costUsd: 0.04,
          }),
        );
        await store.append(
          entry(scope, {
            operationKind: "image",
            model: "img",
            inputTokens: null,
            outputTokens: null,
            totalTokens: null,
            costUsd: null,
          }),
        );
        await store.append(entry(scope));
        const summary = await store.summarize(customer(scope));
        expect(summary.total).toMatchObject({ calls: 3, mediaCalls: 2, mediaUnpriced: 1 });
        const img = summary.models.find((m) => m.model === "img");
        expect(img).toMatchObject({ calls: 2, mediaCalls: 2, mediaUnpriced: 1 });
        expect(img?.counts.inputTokens).toBe(0);
      }));

    it("keeps customer and operator spend apart", () =>
      withFixture(async ({ store, scope }) => {
        await store.append(entry(scope));
        await store.append(entry(scope, { fundingSource: "operator" }));
        await store.append(entry(scope, { fundingSource: "operator" }));
        expect((await store.summarize(customer(scope))).total.calls).toBe(1);
        const operator = { ...scope, fundingSource: "operator" as const };
        expect((await store.summarize(operator)).total.calls).toBe(2);
        expect(await store.listRecent(operator, 10)).toHaveLength(2);
      }));

    it("does not show one space or user's usage to another", () =>
      withFixture(async ({ store, scope, otherSpace, otherUser }) => {
        await store.append(entry(scope));
        for (const other of [otherSpace, otherUser]) {
          expect(await store.listRecent(customer(other), 10)).toEqual([]);
          const summary = await store.summarize(customer(other));
          expect(summary.total.calls).toBe(0);
          expect(summary.models).toEqual([]);
          expect(summary.runs).toBe(0);
        }
      }));

    it("summarizes nothing as zeros", () =>
      withFixture(async ({ store, otherSpace }) => {
        const summary = await store.summarize(customer(otherSpace));
        expect(summary.total).toMatchObject({
          calls: 0,
          sums: { costUsd: 0 },
          counts: { costUsd: 0 },
        });
      }));
  });
}
