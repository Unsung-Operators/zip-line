import { describe, expect, it } from "vitest";
import type { McpServerAssignmentStore } from "../integrations/mcp-server-assignment-store.js";

type Owner = { spaceId: string; userId: string };

type Fixture = {
  store: McpServerAssignmentStore;
  /** A space and a member in it. Each call returns a different one. */
  newOwner: () => Promise<Owner>;
  /** A bot in the owner's space; returns its id. */
  newBot: (owner: Owner) => Promise<string>;
  /** An MCP server of the owner; returns its id. */
  newServer: (owner: Owner) => Promise<string>;
  /** Narrows a grant to the listed tools, as the settings screen does. */
  limitTools: (owner: Owner, botId: string, serverId: string, tools: string[]) => Promise<void>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `McpServerAssignmentStore` backend must have. */
export function describeMcpServerAssignmentContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`McpServerAssignmentStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const byServer = <T extends { serverId: string }>(rows: T[]) =>
      [...rows].sort((a, b) => a.serverId.localeCompare(b.serverId));

    it("lists nothing for a bot with no servers", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const botId = await f.newBot(owner);
        expect(await f.store.listForBot({ ...owner, botId })).toEqual([]);
      }));

    it("assigns with every tool allowed and lists it for that bot only", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const [bot, other] = [await f.newBot(owner), await f.newBot(owner)];
        const serverId = await f.newServer(owner);
        expect(await f.store.assign({ ...owner, botId: bot, serverId })).toEqual({
          botId: bot,
          serverId,
          allowAllTools: true,
          allowedTools: [],
        });
        expect(await f.store.listForBot({ ...owner, botId: bot })).toEqual([
          { botId: bot, serverId, allowAllTools: true, allowedTools: [] },
        ]);
        expect(await f.store.listForBot({ ...owner, botId: other })).toEqual([]);
      }));

    it("keeps existing tool limits when assigned again", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const botId = await f.newBot(owner);
        const serverId = await f.newServer(owner);
        await f.store.assign({ ...owner, botId, serverId });
        await f.limitTools(owner, botId, serverId, ["read"]);
        expect(await f.store.assign({ ...owner, botId, serverId })).toEqual({
          botId,
          serverId,
          allowAllTools: false,
          allowedTools: ["read"],
        });
        expect(await f.store.listForBot({ ...owner, botId })).toHaveLength(1);
      }));

    it("copies every assignment with its limits, leaving what the target has", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const [from, to] = [await f.newBot(owner), await f.newBot(owner)];
        const [a, b, c] = [
          await f.newServer(owner),
          await f.newServer(owner),
          await f.newServer(owner),
        ];
        await f.store.assign({ ...owner, botId: from, serverId: a });
        await f.store.assign({ ...owner, botId: from, serverId: b });
        await f.limitTools(owner, from, b, ["search"]);
        await f.store.assign({ ...owner, botId: to, serverId: a });
        await f.limitTools(owner, to, a, ["own"]);
        await f.store.assign({ ...owner, botId: to, serverId: c });
        await f.store.copyToBot({ ...owner, fromBotId: from, toBotId: to });
        expect(byServer(await f.store.listForBot({ ...owner, botId: to }))).toEqual(
          byServer([
            { botId: to, serverId: a, allowAllTools: false, allowedTools: ["own"] },
            { botId: to, serverId: b, allowAllTools: false, allowedTools: ["search"] },
            { botId: to, serverId: c, allowAllTools: true, allowedTools: [] },
          ]),
        );
        expect(await f.store.listForBot({ ...owner, botId: from })).toHaveLength(2);
      }));

    it("copying from a bot with nothing changes nothing", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const [from, to] = [await f.newBot(owner), await f.newBot(owner)];
        await f.store.copyToBot({ ...owner, fromBotId: from, toBotId: to });
        expect(await f.store.listForBot({ ...owner, botId: to })).toEqual([]);
      }));

    it("keeps one member's assignments from another's", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const other = await f.newOwner();
        const botId = await f.newBot(owner);
        const serverId = await f.newServer(owner);
        await f.store.assign({ ...owner, botId, serverId });
        expect(await f.store.listForBot({ ...other, botId })).toEqual([]);
      }));
  });
}
