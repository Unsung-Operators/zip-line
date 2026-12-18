import type { HistorySearchInput } from "@rakazo/contracts";
import type { Prisma } from "../database/client.js";

/** A message row of the history search, as the executor and the search backends exchange it. */
export interface HistoryRow {
  id: string;
  seq: number;
  role: string;
  runId: string | null;
  replyToMessageId: string | null;
  createdAt: Date;
  blocks: Prisma.JsonValue;
  threadId: string;
  groupId?: string | null;
  botId?: string | null;
  chatName?: string;
  indexed?: boolean;
  /** Set by a backend that pages a stream of messages: where the stream stands after this row. */
  offsetAfter?: number;
}

/** One page of this chat's search: what a `MessageSearchStore` hands the history search. */
export interface ThreadSearchPageRequest {
  /** The words to find; none lists by `kinds` alone. */
  queries: string[];
  kinds?: HistorySearchInput["kinds"];
  botId?: string;
  before?: Date;
  after?: Date;
  /** Only messages below this sequence; the caller's boundary and cursor, already combined. */
  beforeSeq?: number;
  /** At most this many rows, newest sequence first. */
  limit: number;
}
export type ThreadSearchRow = HistoryRow;
/** A page of rows; `resumeBeforeSeq` says a backend stopped looking early and where to go on. */
export interface ThreadSearchPage {
  rows: ThreadSearchRow[];
  resumeBeforeSeq?: number;
}

/** One page of the offset-paged search (several queries in this chat, or my chats and a bot's). */
export interface ChatSearchPageRequest {
  /** This chat, every chat the run may read, or only this bot's chats. */
  scope: "this_chat" | "my_chats" | "bot";
  queries: string[];
  kinds?: HistorySearchInput["kinds"];
  botId?: string;
  before?: Date;
  after?: Date;
  /** Messages of the searching chat at or after this sequence stay out (cursor and boundary). */
  beforeSeq?: number;
  /** Rows to skip: candidates on Postgres, stream positions on a backend that sets `consumed`. */
  offset: number;
  /** At most this many rows, newest first. */
  limit: number;
}
/**
 * A page of an offset search. A backend that walks a stream of messages and filters in the
 * application sets `consumed` (stream positions passed, matching or not, so the next offset
 * continues from `offset + consumed`) and `more` when it stopped for its read budget with the
 * stream not finished. Rows may then carry `offsetAfter`.
 */
export interface ChatSearchPage {
  rows: ThreadSearchRow[];
  consumed?: number;
  more?: boolean;
}
