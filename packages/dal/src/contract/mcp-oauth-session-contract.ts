import { describe, expect, it } from "vitest";
import type { McpOAuthSessionStore } from "../integrations/mcp-oauth-session-store.js";

type Actor = { spaceId: string; userId: string };

type Fixture = {
  store: McpOAuthSessionStore;
  /** A space and a user in it. Each call returns a different one. */
  newActor: () => Promise<Actor>;
  /** An MCP server the actor can sign in to; returns its id. */
  newServer: (actor: Actor) => Promise<string>;
  newSessionId: () => string;
  cleanup?: () => Promise<void>;
};

const MINUTE = 60_000;

/** The behaviour every `McpOAuthSessionStore` backend must have. */
export function describeMcpOAuthSessionContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`McpOAuthSessionStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    const sessionFor = async (f: Fixture, actor: Actor, extra: { createdAt?: Date } = {}) => {
      const serverId = await f.newServer(actor);
      const id = f.newSessionId();
      await f.store.create({
        id,
        ...actor,
        serverId,
        endpoint: "https://example.invalid/mcp",
        redirectUri: "https://example.invalid/callback",
        oauthCiphertext: "ciphertext",
        ...extra,
      });
      return { id, serverId };
    };
    const longAgo = () => new Date(Date.now() - 60 * MINUTE);

    it("finds what it created, for that actor only", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const other = await f.newActor();
        const { id, serverId } = await sessionFor(f, { ...actor });
        const notBefore = new Date(Date.now() - 10 * MINUTE);
        expect(await f.store.find({ ...actor, id, notBefore })).toMatchObject({
          id,
          ...actor,
          serverId,
          endpoint: "https://example.invalid/mcp",
          redirectUri: "https://example.invalid/callback",
          oauthCiphertext: "ciphertext",
          botId: null,
        });
        expect(await f.store.find({ ...other, id, notBefore })).toBeUndefined();
        expect(await f.store.find({ ...actor, id: "no-such-session", notBefore })).toBeUndefined();
      }));

    it("keeps the bot a sign-in started from", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const serverId = await f.newServer(actor);
        const id = f.newSessionId();
        await f.store.create({
          id,
          ...actor,
          serverId,
          endpoint: "e",
          redirectUri: "r",
          oauthCiphertext: "c",
          botId: "bot-1",
        });
        const found = await f.store.find({ ...actor, id, notBefore: longAgo() });
        expect(found?.botId).toBe("bot-1");
      }));

    it("never resolves a session created before notBefore", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const { id } = await sessionFor(f, actor, {
          createdAt: new Date(Date.now() - 120 * MINUTE),
        });
        const notBefore = new Date(Date.now() - 10 * MINUTE);
        expect(await f.store.find({ ...actor, id, notBefore })).toBeUndefined();
        const wide = new Date(Date.now() - 240 * MINUTE);
        expect(await f.store.find({ ...actor, id, notBefore: wide })).toBeDefined();
      }));

    it("counts only the actor's own sessions", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const other = await f.newActor();
        expect(await f.store.countForActor(actor)).toBe(0);
        await sessionFor(f, actor);
        await sessionFor(f, actor);
        await sessionFor(f, other);
        expect(await f.store.countForActor(actor)).toBe(2);
        expect(await f.store.countForActor(other)).toBe(1);
      }));

    it("refuses a duplicate id", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const { id, serverId } = await sessionFor(f, actor);
        await expect(
          f.store.create({
            id,
            ...actor,
            serverId,
            endpoint: "e",
            redirectUri: "r",
            oauthCiphertext: "c",
          }),
        ).rejects.toThrow();
      }));

    it("lets exactly one concurrent callback consume a session", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const { id } = await sessionFor(f, actor);
        const results = await Promise.all([
          f.store.consume({ ...actor, id }),
          f.store.consume({ ...actor, id }),
          f.store.consume({ ...actor, id }),
        ]);
        expect(results.filter(Boolean)).toHaveLength(1);
        expect(await f.store.find({ ...actor, id, notBefore: longAgo() })).toBeUndefined();
        expect(await f.store.consume({ ...actor, id })).toBe(false);
      }));

    it("does not let another actor consume or discard it", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const other = await f.newActor();
        const { id } = await sessionFor(f, actor);
        expect(await f.store.consume({ ...other, id })).toBe(false);
        await f.store.discard({ ...other, id });
        expect(await f.store.find({ ...actor, id, notBefore: longAgo() })).toBeDefined();
        await f.store.discard({ ...actor, id });
        expect(await f.store.find({ ...actor, id, notBefore: longAgo() })).toBeUndefined();
      }));

    it("discards the actor's sessions for one server only", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const other = await f.newActor();
        const first = await sessionFor(f, actor);
        const second = await sessionFor(f, actor);
        const theirs = await sessionFor(f, other);
        await f.store.discardForServer({ ...actor, serverId: first.serverId });
        const notBefore = longAgo();
        expect(await f.store.find({ ...actor, id: first.id, notBefore })).toBeUndefined();
        expect(await f.store.find({ ...actor, id: second.id, notBefore })).toBeDefined();
        expect(await f.store.find({ ...other, id: theirs.id, notBefore })).toBeDefined();
      }));

    it("sweeping never removes a fresh session", () =>
      withFixture(async (f) => {
        const actor = await f.newActor();
        const { id } = await sessionFor(f, actor);
        await f.store.sweepOlderThan(new Date(Date.now() - 10 * MINUTE));
        expect(await f.store.find({ ...actor, id, notBefore: longAgo() })).toBeDefined();
      }));
  });
}
