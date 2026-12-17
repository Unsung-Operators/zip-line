import { defineStore } from "../types.js";

/**
 * Each member's own read state for a chat (D2, epic #1): how far they have read, whether it is
 * marked unread, and any snooze. A chat with no state for someone is caught up and not snoozed.
 * The thread's newest message sequence is owned by the thread itself (`nextMessageSeq - 1`); the
 * store reads it from there, so callers never pass a stale one.
 */
export type ThreadReader = {
  readonly spaceId: string;
  readonly threadId: string;
  readonly userId: string;
};

type ThreadReadState = {
  readonly unread: boolean;
  /** Highest message sequence this member has read; -1 when none. */
  readonly lastReadSeq: number;
  readonly snoozedUntil: Date | null;
};

export interface ThreadReadStore {
  get(reader: ThreadReader): Promise<ThreadReadState | undefined>;
  /**
   * Marks the chat read up to `displayedSeq` (or the newest message). Never moves the cursor
   * backwards, and a partial acknowledgement keeps the unread flag. Returns where the "New"
   * divider goes (the sequence read before this visit), or null when there is none.
   */
  markRead(reader: ThreadReader, options?: { displayedSeq?: number }): Promise<number | null>;
  /** Mark as Read or Unread from the chat list; the cursor does not move when marking unread. */
  setUnread(reader: ThreadReader, unread: boolean): Promise<void>;
  /** Snoozes the chat until `until`, or wakes it with null. */
  setSnooze(reader: ThreadReader, until: Date | null): Promise<void>;
  /** Which of `userIds` have the chat snoozed right now. */
  membersSnoozing(
    thread: { spaceId: string; threadId: string },
    userIds: readonly string[],
  ): Promise<Set<string>>;
}

export const THREAD_READ_STORE = defineStore<ThreadReadStore>("ThreadReadStore");
