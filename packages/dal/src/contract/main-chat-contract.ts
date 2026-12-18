import { describe, expect, it } from "vitest";
import type { MainChatStore } from "../threads/main-chat-store.js";

type Fixture = {
  spaceId: string;
  ada: string;
  bea: string;
  store: MainChatStore;
  /** A bot of the space with no chat yet. */
  newBot(name: string): Promise<string>;
  /** A group of the space (holding `botIds`) with no chat yet. */
  newGroup(name: string, botIds: string[]): Promise<string>;
  cleanup(): Promise<void>;
};

/** The behaviour every `MainChatStore` backend must have. */
export function describeMainChatContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`MainChatStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup();
      }
    }

    it("creates a bot's chat once and finds it again", () =>
      withFixture(async ({ spaceId, ada, store, newBot }) => {
        const botId = await newBot("Helper");
        const other = await newBot("Other");
        expect(await store.find(spaceId, { botId })).toBeNull();
        const first = await store.createBotChat({ spaceId, userId: ada, botId, name: "Helper" });
        expect(first.created).toBe(true);
        const again = await store.createBotChat({ spaceId, userId: ada, botId, name: "Helper" });
        expect(again).toEqual({ id: first.id, created: false });
        expect(await store.find(spaceId, { botId })).toBe(first.id);
        const second = await store.createBotChat({
          spaceId,
          userId: ada,
          botId: other,
          name: "Other",
        });
        expect(second.id).not.toBe(first.id);
      }));

    it("settles racing creators of one bot chat on one chat", () =>
      withFixture(async ({ spaceId, ada, bea, store, newBot }) => {
        const botId = await newBot("Racer");
        const results = await Promise.all(
          [ada, bea, ada, bea].map((userId) =>
            store.createBotChat({ spaceId, userId, botId, name: "Racer" }),
          ),
        );
        expect(new Set(results.map((result) => result.id)).size).toBe(1);
        expect(results.filter((result) => result.created)).toHaveLength(1);
      }));

    it("creates a group's chat once", () =>
      withFixture(async ({ spaceId, ada, store, newBot, newGroup }) => {
        const bots = [await newBot("One"), await newBot("Two")];
        const groupId = await newGroup("Crew", bots);
        const first = await store.createGroupChat({
          spaceId,
          userId: ada,
          groupId,
          name: "Crew",
          botIds: bots,
        });
        expect(first.created).toBe(true);
        await expect(
          store.createGroupChat({ spaceId, userId: ada, groupId, name: "Crew", botIds: bots }),
        ).resolves.toEqual({ id: first.id, created: false });
        expect(await store.find(spaceId, { groupId })).toBe(first.id);
      }));

    it("gives each member their own chat per private bot, created where missing", () =>
      withFixture(async ({ spaceId, ada, bea, store, newBot }) => {
        const one = await newBot("One");
        const two = await newBot("Two");
        const adaOne = await store.ensureMemberChats({
          spaceId,
          userId: ada,
          bots: [{ id: one, name: "One" }],
        });
        expect([...adaOne.keys()]).toEqual([one]);
        const adaBoth = await store.ensureMemberChats({
          spaceId,
          userId: ada,
          bots: [
            { id: one, name: "One" },
            { id: two, name: "Two" },
          ],
        });
        expect(adaBoth.get(one)).toBe(adaOne.get(one));
        expect(adaBoth.get(two)).toBeTruthy();
        expect(adaBoth.get(two)).not.toBe(adaBoth.get(one));
        const beaOne = await store.ensureMemberChats({
          spaceId,
          userId: bea,
          bots: [{ id: one, name: "One" }],
        });
        expect(beaOne.get(one)).not.toBe(adaOne.get(one));
        expect(await store.find(spaceId, { memberBotId: one, memberUserId: bea })).toBe(
          beaOne.get(one),
        );
        expect(await store.ensureMemberChats({ spaceId, userId: ada, bots: [] })).toEqual(
          new Map(),
        );
      }));

    it("settles racing creators of one member chat on one chat", () =>
      withFixture(async ({ spaceId, ada, store, newBot }) => {
        const botId = await newBot("Racer");
        const runs = await Promise.all(
          [1, 2, 3].map(() =>
            store.ensureMemberChats({
              spaceId,
              userId: ada,
              bots: [{ id: botId, name: "Racer" }],
            }),
          ),
        );
        expect(new Set(runs.map((run) => run.get(botId))).size).toBe(1);
      }));

    it("ignores an index sync for a chat it does not know", () =>
      withFixture(async ({ spaceId, store }) => {
        await expect(
          store.syncChatIndex({ spaceId, threadId: "nope", name: "Renamed", archived: true }),
        ).resolves.toBeUndefined();
      }));
  });
}
