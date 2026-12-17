import type { Prisma } from "@rakazo/db";
import { defineStore } from "../types.js";

type Json = Prisma.JsonValue;

/** A stored message as history readers see it; the store hands rows back unchanged. */
export type HistoryMessage = {
  readonly id: string;
  readonly threadId: string;
  readonly seq: number;
  readonly role: string;
  readonly blocks: Json;
  readonly botId: string | null;
  readonly authorUserId: string | null;
  readonly replyToMessageId: string | null;
  readonly replyQuote: string | null;
  readonly replyQuotes: Json | null;
  readonly runId: string | null;
  readonly clientNonce: string | null;
  readonly createdAt: Date;
};

type ThreadRef = { readonly threadId: string; readonly spaceId: string };

/**
 * A chat's message history (D2, epic #1): the reads behind paging, jump-to-message and the
 * sidebar's last-activity summaries. Messages are ordered by their per-chat sequence number.
 * Writing a message stays with the thread's own operations; this store only reads.
 */
export interface ThreadHistoryStore {
  /** The sequence of one message of the chat, or undefined when it is gone (a cleared chat). */
  seqOf(thread: ThreadRef, messageId: string): Promise<number | undefined>;
  /**
   * Up to `take` messages older than `before` (the newest when it is omitted), newest first. The
   * caller asks for one more than it shows to learn whether older ones remain.
   */
  pageBefore(
    thread: ThreadRef,
    options: { before?: number; take: number },
  ): Promise<HistoryMessage[]>;
  /** Up to `limit` messages with `minSeq <= seq <= maxSeq`, oldest first. */
  window(
    thread: ThreadRef,
    range: { minSeq: number; maxSeq: number; limit: number },
  ): Promise<HistoryMessage[]>;
  /** Whether the chat has any message older than `seq`. */
  hasOlder(thread: ThreadRef, seq: number): Promise<boolean>;
  /** When each chat last got a message; a chat with none is absent from the map. */
  lastActivity(spaceId: string, threadIds: readonly string[]): Promise<Map<string, Date>>;
}

export const THREAD_HISTORY_STORE = defineStore<ThreadHistoryStore>("ThreadHistoryStore");
