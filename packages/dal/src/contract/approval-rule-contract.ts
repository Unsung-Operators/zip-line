import { describe, expect, it } from "vitest";
import type { ApprovalRuleOwner, ApprovalRuleStore } from "../routines/approval-rule-store.js";
import { ApprovalRuleStricterError } from "../routines/approval-rule-store.js";

type Fixture = {
  store: ApprovalRuleStore;
  /** An account's rules, and the same person's copy inside a Space. */
  account: ApprovalRuleOwner;
  space: ApprovalRuleOwner;
  /** Another member of the same Space, and the same person in another Space. */
  otherMember: ApprovalRuleOwner;
  otherSpace: ApprovalRuleOwner;
  cleanup?: () => Promise<void>;
};

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const rule = (effect: string, matchKind: string, matchValue: string) => ({
  effect,
  matchKind,
  matchValue,
});

/** The behaviour every `ApprovalRuleStore` backend must have. */
export function describeApprovalRuleContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`ApprovalRuleStore contract: ${name}`, () => {
    async function withRules(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("saves a rule and lists the owner's rules oldest first", () =>
      withRules(async ({ store, space }) => {
        const first = await store.save(space, rule("always_allow", "tool", "web_fetch"));
        await pause(5);
        const second = await store.save(space, rule("never", "site", "example.com"));
        expect(first).toMatchObject({
          effect: "always_allow",
          matchKind: "tool",
          matchValue: "web_fetch",
        });
        expect(first.id).toBeTruthy();
        expect((await store.list(space)).map((r) => r.id)).toEqual([first.id, second.id]);
      }));

    it("keeps one rule per match: another effect or spelling replaces it", () =>
      withRules(async ({ store, space }) => {
        const allow = await store.save(space, rule("always_allow", "site", "Example.com"));
        const ask = await store.save(space, rule("always_ask", "site", "example.com"));
        expect(ask.id).not.toBe(allow.id);
        expect(await store.list(space)).toEqual([ask]);
        const same = await store.save(space, rule("always_ask", "site", "example.com"));
        expect(same).toEqual(ask);
        expect(await store.list(space)).toHaveLength(1);
      }));

    it("treats the same value under another kind as another match", () =>
      withRules(async ({ store, space }) => {
        await store.save(space, rule("always_allow", "tool", "shared"));
        await store.save(space, rule("never", "site", "shared"));
        expect(await store.list(space)).toHaveLength(2);
      }));

    it("keeps connection tool paths case-sensitive and ignores the display name", () =>
      withRules(async ({ store, space }) => {
        const value = (path: string, connectionName: string) =>
          `connection-tool:${JSON.stringify({ connectionId: "c1", path, connectionName })}`;
        await store.save(space, rule("always_allow", "connection_tool", value("Read", "One")));
        await store.save(space, rule("always_allow", "connection_tool", value("read", "One")));
        expect(await store.list(space)).toHaveLength(2);
        await store.save(space, rule("never", "connection_tool", value("read", "Renamed")));
        const rules = await store.list(space);
        expect(rules).toHaveLength(2);
        expect(rules.map((r) => r.effect).sort()).toEqual(["always_allow", "never"]);
      }));

    it("keepStricter refuses to replace a rule that is not always allow", () =>
      withRules(async ({ store, space }) => {
        const ask = await store.save(space, rule("always_ask", "site", "*"));
        await expect(
          store.save(space, rule("always_allow", "site", "*"), { keepStricter: true }),
        ).rejects.toBeInstanceOf(ApprovalRuleStricterError);
        expect(await store.list(space)).toEqual([ask]);
        const allow = await store.save(space, rule("always_allow", "site", "other.test"), {
          keepStricter: true,
        });
        expect(allow.effect).toBe("always_allow");
      }));

    it("keeps account rules, a member's Space rules, other members and other Spaces apart", () =>
      withRules(async ({ store, account, space, otherMember, otherSpace }) => {
        const mine = rule("always_allow", "tool", "web_fetch");
        await store.save(account, mine);
        expect(await store.list(space)).toEqual([]);
        await store.save(space, rule("never", "tool", "web_fetch"));
        expect((await store.list(account)).map((r) => r.effect)).toEqual(["always_allow"]);
        expect((await store.list(space)).map((r) => r.effect)).toEqual(["never"]);
        expect(await store.list(otherMember)).toEqual([]);
        expect(await store.list(otherSpace)).toEqual([]);
      }));

    it("removes one rule by id, only for its owner", () =>
      withRules(async ({ store, space, otherMember }) => {
        const saved = await store.save(space, rule("never", "tool", "web_fetch"));
        expect(await store.remove(otherMember, saved.id)).toBe(false);
        expect(await store.remove(space, "missing-id")).toBe(false);
        expect(await store.list(space)).toHaveLength(1);
        expect(await store.remove(space, saved.id)).toBe(true);
        expect(await store.remove(space, saved.id)).toBe(false);
        expect(await store.list(space)).toEqual([]);
      }));

    it("removes every rule of an owner and nobody else's", () =>
      withRules(async ({ store, account, space }) => {
        for (let i = 0; i < 30; i++) await store.save(space, rule("never", "tool", `tool_${i}`));
        await store.save(account, rule("never", "tool", "kept"));
        expect(await store.removeAll(space)).toBe(30);
        expect(await store.list(space)).toEqual([]);
        expect(await store.list(account)).toHaveLength(1);
        expect(await store.removeAll(space)).toBe(0);
      }));

    it("lets two concurrent saves of one match with different effects leave exactly one rule", () =>
      withRules(async ({ store, space }) => {
        await Promise.all([
          store.save(space, rule("always_allow", "tool", "web_fetch")),
          store.save(space, rule("never", "tool", "web_fetch")),
          store.save(space, rule("always_ask", "tool", "web_fetch")),
        ]);
        expect(await store.list(space)).toHaveLength(1);
      }));
  });
}
