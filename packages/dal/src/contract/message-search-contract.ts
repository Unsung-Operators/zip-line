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
  /** Chat-wide search: a member's chats, and a chat of another space that must never show up. */
  wide: {
    /** `scope`, granted my_chats for `actor`. */
    scope: HistoryScope;
    /** A second chat of the same member that my chats includes. */
    sibling: HistoryScope;
    /** A chat of another space. */
    foreign: HistoryScope;
    actor: { spaceId: string; userId: string };
  };
  cleanup?: () => Promise<void>;
};

const pause = () => new Promise((resolve) => setTimeout(resolve, 5));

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

    /** Pages through the offset search the way the history search does. */
    async function drain(
      f: Fixture,
      scope: HistoryScope,
      request: Omit<Parameters<MessageSearchStore["searchChatsPage"]>[1], "offset" | "limit">,
      limit = 2,
    ) {
      const rows: Array<{ threadId: string; seq: number; chatName?: string }> = [];
      let offset = 0;
      for (let calls = 0; calls < 50; calls++) {
        const page = await f.store.searchChatsPage(scope, { ...request, offset, limit });
        rows.push(...page.rows);
        const start = offset;
        offset = page.rows.at(-1)?.offsetAfter ?? offset + page.rows.length;
        if (page.consumed !== undefined) offset = Math.max(offset, start + page.consumed);
        if (!page.more && page.rows.length < limit) break;
      }
      return rows;
    }

    it("searches this chat by offset with several queries", () =>
      withChat(async (f) => {
        await f.append(f.scope, "user", text("kestrel one"));
        await pause();
        await f.append(f.otherScope, "user", text("kestrel elsewhere"));
        await pause();
        await f.append(f.scope, "user", text("merlin two"));
        await pause();
        await f.append(f.scope, "user", text("nothing"));
        const rows = await drain(f, f.scope, {
          scope: "this_chat",
          queries: ["kestrel", "merlin"],
        });
        expect(rows.map((row) => [row.threadId, row.seq])).toEqual([
          [f.scope.threadId, 1],
          [f.scope.threadId, 0],
        ]);
      }));

    it("searches my chats newest first across chats, never another space's", () =>
      withChat(async (f) => {
        await f.append(f.wide.scope, "user", text("avocet first"));
        await pause();
        await f.append(f.wide.sibling, "user", text("avocet second"));
        await pause();
        await f.append(f.wide.foreign, "user", text("avocet foreign"));
        await pause();
        await f.append(f.wide.scope, "bot", text("avocet third"));
        await f.append(f.wide.scope, "user", text("unrelated"));
        const rows = await drain(f, f.wide.scope, { scope: "my_chats", queries: ["avocet"] });
        expect(rows.map((row) => [row.threadId, row.seq])).toEqual([
          [f.wide.scope.threadId, 1],
          [f.wide.sibling.threadId, 0],
          [f.wide.scope.threadId, 0],
        ]);
      }));

    it("leaves out the searching chat's messages from the boundary on", () =>
      withChat(async (f) => {
        await f.append(f.wide.scope, "user", text("godwit a"));
        await pause();
        await f.append(f.wide.scope, "user", text("godwit b"));
        await pause();
        await f.append(f.wide.sibling, "user", text("godwit c"));
        const rows = await drain(f, f.wide.scope, {
          scope: "my_chats",
          queries: ["godwit"],
          beforeSeq: 1,
        });
        expect(rows.map((row) => [row.threadId, row.seq])).toEqual([
          [f.wide.sibling.threadId, 0],
          [f.wide.scope.threadId, 0],
        ]);
      }));

    it("searches a bot's chats", () =>
      withChat(async (f) => {
        await f.append(f.wide.scope, "user", text("knot sandpiper"));
        await f.append(f.wide.foreign, "user", text("knot sandpiper"));
        const rows = await drain(f, f.wide.scope, { scope: "bot", queries: ["sandpiper"] });
        expect(rows.map((row) => row.threadId)).toEqual([f.wide.scope.threadId]);
      }));

    it("finds message text for the content search, as a case-insensitive substring", () =>
      withChat(async (f) => {
        await f.append(f.wide.scope, "user", text("Lunch at the Sailloft"));
        await f.append(f.wide.scope, "user", [{ kind: "delivery", text: "sailloft prompt" }]);
        await f.append(f.wide.foreign, "user", text("sailloft elsewhere"));
        const hits: Array<{ id: string; threadId: string }> = [];
        for await (const page of f.store.searchSpaceMessages(f.wide.actor, {
          query: "SAILLOFT",
          openGroupIds: [],
        }))
          hits.push(...page);
        expect(hits.map((hit) => hit.threadId)).toEqual([f.wide.scope.threadId]);
      }));
  });
}
