import { describe, expect, it } from "vitest";
import type { BotStore } from "../identity/bot-store.js";

type Owner = { spaceId: string; userId: string };

type Fixture = {
  store: BotStore;
  /** A space and a member in it. Each call returns a different one. */
  newOwner: () => Promise<Owner>;
  cleanup?: () => Promise<void>;
};

/** The behaviour every `BotStore` backend must have. */
export function describeBotContract(name: string, setup: () => Promise<Fixture>, enabled = true) {
  describe.skipIf(!enabled)(`BotStore contract: ${name}`, () => {
    async function withFixture(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }
    const key = () => `spawn-${Math.random().toString(36).slice(2, 10)}`;

    it("creates with the column defaults and reads it back", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create({ ...owner, name: "Ada", color: "#fff" });
        expect(created).toMatchObject({
          ...owner,
          name: "Ada",
          color: "#fff",
          description: "",
          instructions: "",
          instructionHistory: [],
          avatarSet: "organic",
          avatarSetPinned: false,
          notifyOnFinish: true,
          pinned: false,
          position: 0,
          sectionId: null,
          archivedAt: null,
          parentBotId: null,
          spawnKey: null,
          memoryScope: null,
          screenGeneration: 0,
          computerId: null,
          computerSwitching: false,
          browserEgress: null,
          voiceId: null,
          autoSpeak: false,
          modelProvider: null,
          modelId: null,
          modelCredentialId: null,
          thinkingLevel: null,
          disabledBuiltinTools: [],
          webhookSecretId: null,
          teamChatAmbientEnabled: false,
          teamChatRules: "",
          crossSpaceCommunication: true,
          dailyCheckIns: true,
          fleetManagement: true,
          replyMode: "chat",
          historySearchDefaultScope: null,
          maxParallelThreads: null,
          historyControls: null,
          conversationMode: "shared",
        });
        expect(created!.id).toBeTruthy();
        expect(await f.store.get({ spaceId: owner.spaceId, id: created!.id })).toEqual(created);
      }));

    it("stores the optional fields it is given", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create({
          ...owner,
          name: "Grace",
          color: "#000",
          description: "d",
          instructions: "do things",
          instructionHistory: [{ at: 1, text: "old" }],
          pinned: true,
          position: 3,
          spawnKey: key(),
          disabledBuiltinTools: ["shell", "web_search"],
          historyControls: { replay: "recent", recentMessages: 5 },
          maxParallelThreads: 4,
          replyMode: "messages",
          conversationMode: "private",
        });
        const read = await f.store.get({ spaceId: owner.spaceId, id: created!.id });
        expect(read).toMatchObject({
          description: "d",
          instructions: "do things",
          instructionHistory: [{ at: 1, text: "old" }],
          pinned: true,
          position: 3,
          disabledBuiltinTools: ["shell", "web_search"],
          historyControls: { replay: "recent", recentMessages: 5 },
          maxParallelThreads: 4,
          replyMode: "messages",
          conversationMode: "private",
        });
      }));

    it("refuses a taken spawn key in the same space and writes nothing", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const spawnKey = key();
        const first = await f.store.create({ ...owner, name: "One", color: "#1", spawnKey });
        expect(await f.store.create({ ...owner, name: "Two", color: "#2", spawnKey })).toBeNull();
        expect(await f.store.listForOwner(owner)).toContainEqual(first);
        expect((await f.store.listForOwner(owner)).filter((bot) => bot.name === "Two")).toEqual([]);
        const other = await f.newOwner();
        expect(
          await f.store.create({ ...other, name: "Three", color: "#3", spawnKey }),
        ).not.toBeNull();
      }));

    it("does not show a bot in another space", () =>
      withFixture(async (f) => {
        const [owner, other] = [await f.newOwner(), await f.newOwner()];
        const created = await f.store.create({ ...owner, name: "Ada", color: "#fff" });
        expect(await f.store.get({ spaceId: other.spaceId, id: created!.id })).toBeNull();
        expect(
          await f.store.update({
            spaceId: other.spaceId,
            id: created!.id,
            changes: { name: "Hijacked" },
          }),
        ).toBeNull();
        expect(await f.store.get({ spaceId: owner.spaceId, id: created!.id })).toMatchObject({
          name: "Ada",
        });
        expect(await f.store.get({ spaceId: owner.spaceId, id: "missing" })).toBeNull();
      }));

    it("lists the owner's bots by id, leaving archived ones out unless asked", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        // A fixture owner may already hold a starter bot; only the bots made here are compared.
        const before = (await f.store.listForOwner({ ...owner, includeArchived: true })).map(
          (bot) => bot.id,
        );
        const mine = (bots: { id: string }[]) =>
          bots.map((bot) => bot.id).filter((id) => !before.includes(id));
        const a = await f.store.create({ ...owner, name: "A", color: "#a" });
        const b = await f.store.create({ ...owner, name: "B", color: "#b" });
        await f.store.update({
          spaceId: owner.spaceId,
          id: b!.id,
          changes: { archivedAt: new Date() },
        });
        await f.store.create({ ...(await f.newOwner()), name: "Other", color: "#o" });
        expect(mine(await f.store.listForOwner(owner))).toEqual([a!.id]);
        expect(mine(await f.store.listForOwner({ ...owner, includeArchived: true }))).toEqual(
          [a!.id, b!.id].sort(),
        );
      }));

    it("updates fields, clears them with null and refreshes updatedAt", () =>
      withFixture(async (f) => {
        const owner = await f.newOwner();
        const created = await f.store.create({
          ...owner,
          name: "Old",
          color: "#fff",
          modelId: "m1",
          historyControls: { replay: "full" },
        });
        await new Promise((resolve) => setTimeout(resolve, 5));
        const archivedAt = new Date("2031-01-02T03:04:05.000Z");
        const updated = await f.store.update({
          spaceId: owner.spaceId,
          id: created!.id,
          changes: {
            name: "New",
            modelId: null,
            historyControls: null,
            archivedAt,
            disabledBuiltinTools: ["shell"],
            pinned: true,
          },
        });
        expect(updated).toMatchObject({
          name: "New",
          modelId: null,
          historyControls: null,
          disabledBuiltinTools: ["shell"],
          pinned: true,
          userId: owner.userId,
          color: "#fff",
        });
        expect(updated!.archivedAt?.getTime()).toBe(archivedAt.getTime());
        expect(updated!.updatedAt.getTime()).toBeGreaterThan(created!.updatedAt.getTime());
        expect(await f.store.get({ spaceId: owner.spaceId, id: created!.id })).toEqual(updated);
        expect(
          await f.store.update({ spaceId: owner.spaceId, id: "missing", changes: { name: "x" } }),
        ).toBeNull();
      }));
  });
}
