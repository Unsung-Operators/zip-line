import type { HistoryScope } from "@rakazo/db";
import { describe, expect, it } from "vitest";
import type { MessageSearchStore } from "../search/message-search-store.js";

type Fixture = {
  store: MessageSearchStore;
  /** The search scope of an empty chat the scope's bot can read. */
  scope: HistoryScope;
  /** A second chat of the same bot and space, to prove searches stay in one chat. */
  otherScope: HistoryScope;
  /** Appends a message through the backend's message store. */
  append(
    scope: HistoryScope,
    role: "user" | "bot",
    blocks: Array<Record<string, unknown>>,
  ): Promise<{ id: string; seq: number }>;
  cleanup?: () => Promise<void>;
};

const text = (value: string) => [{ kind: "text", text: value }];
const seqs = async (
  fixture: Fixture,
  request: Parameters<MessageSearchStore["searchThreadPage"]>[1],
) => (await fixture.store.searchThreadPage(fixture.scope, request)).rows.map((row) => row.seq);

/** What every `MessageSearchStore` backend must do for "search this chat". */
export function describeMessageSearchContract(
  name: string,
  setup: () => Promise<Fixture>,
  enabled = true,
) {
  describe.skipIf(!enabled)(`MessageSearchStore contract: ${name}`, () => {
    async function withChat(test: (f: Fixture) => Promise<void>) {
      const fixture = await setup();
      try {
        await test(fixture);
      } finally {
        await fixture.cleanup?.();
      }
    }

    it("finds messages that have every word, newest first, ignoring case and punctuation", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("Quarterly harbor survey is due"));
        await f.append(f.scope, "bot", text("Noted: the Harbor, Survey! deadline"));
        await f.append(f.scope, "user", text("harbor only here"));
        await f.append(f.scope, "user", text("unrelated"));
        expect(await seqs(f, { queries: ["HARBOR survey"], limit: 10 })).toEqual([1, 0]);
        expect(await seqs(f, { queries: ["harbor"], limit: 10 })).toEqual([2, 1, 0]);
        expect(await seqs(f, { queries: ["lighthouse"], limit: 10 })).toEqual([]);
      }));

    it("finds a file by the parts of its name", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", [
          {
            kind: "file",
            artifactId: "a1",
            name: "q3-report.pdf",
            mimeType: "application/pdf",
            size: 3,
          },
        ]);
        expect(await seqs(f, { queries: ["q3-report.pdf"], limit: 10 })).toEqual([0]);
        expect(await seqs(f, { queries: ["report"], limit: 10 })).toEqual([0]);
      }));

    it("returns a message that matches any of several queries", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("osprey nest"));
        await f.append(f.scope, "user", text("heron colony"));
        await f.append(f.scope, "user", text("sparrow"));
        expect(await seqs(f, { queries: ["osprey", "heron"], limit: 10 })).toEqual([1, 0]);
      }));

    it("pages by sequence with a limit and a before-sequence cursor", () =>
      withChat(async (f) => {
        for (let i = 0; i < 5; i++) await f.append(f.scope, "user", text(`tide note ${i}`));
        expect(await seqs(f, { queries: ["tide"], limit: 2 })).toEqual([4, 3]);
        expect(await seqs(f, { queries: ["tide"], limit: 2, beforeSeq: 3 })).toEqual([2, 1]);
        expect(await seqs(f, { queries: ["tide"], limit: 5, beforeSeq: 1 })).toEqual([0]);
      }));

    it("keeps to one chat", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("shared word cormorant"));
        await f.append(f.otherScope, "user", text("cormorant elsewhere"));
        const rows = (
          await f.store.searchThreadPage(f.scope, { queries: ["cormorant"], limit: 10 })
        ).rows;
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ threadId: f.scope.threadId, role: "user", seq: 0 });
      }));

    it("lists by kind when there is no query, and narrows a query by kind", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("pelican question"));
        await f.append(f.scope, "bot", text("pelican answer"));
        await f.append(f.scope, "user", text("second question"));
        expect(await seqs(f, { queries: [], kinds: ["user_messages"], limit: 10 })).toEqual([2, 0]);
        expect(
          await seqs(f, { queries: ["pelican"], kinds: ["user_messages"], limit: 10 }),
        ).toEqual([0]);
        expect(await seqs(f, { queries: ["pelican"], kinds: ["bot_replies"], limit: 10 })).toEqual([
          1,
        ]);
      }));

    it("narrows by date", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("gull sighting"));
        const future = new Date(Date.now() + 3_600_000);
        const past = new Date(Date.now() - 3_600_000);
        expect(await seqs(f, { queries: ["gull"], limit: 10, before: future })).toEqual([0]);
        expect(await seqs(f, { queries: ["gull"], limit: 10, before: past })).toEqual([]);
        expect(await seqs(f, { queries: ["gull"], limit: 10, after: past })).toEqual([0]);
        expect(await seqs(f, { queries: ["gull"], limit: 10, after: future })).toEqual([]);
      }));

    it("returns the message's own fields", () =>
      withChat(async (f) => {
        const first = await f.append(f.scope, "user", text("plover"));
        const { rows } = await f.store.searchThreadPage(f.scope, { queries: ["plover"], limit: 1 });
        expect(rows[0]).toMatchObject({
          id: first.id,
          seq: first.seq,
          role: "user",
          blocks: text("plover"),
          threadId: f.scope.threadId,
        });
        expect(rows[0]!.createdAt).toBeInstanceOf(Date);
      }));
  });
}
