import { defineStore } from "../types.js";
import type { ThreadReader } from "./thread-read-store.js";

type Thread = { readonly spaceId: string; readonly threadId: string };

/**
 * How a chat becomes unread for members (D2, epic #1), next to the read state in
 * `ThreadReadStore`: from a chosen message, and for everyone who should hear about a new one.
 */
export interface ThreadUnreadStore {
  /**
   * Marks the chat unread for one person from one of its messages: their read cursor moves to just
   * before it, so the New divider goes above it. False when the message is gone (the chat was
   * cleared) or the chat does not exist.
   */
  markUnreadFrom(reader: ThreadReader, messageId: string): Promise<boolean>;
  /**
   * Fan-out of a new message: marks the chat unread for each of `recipients` (the caller resolves
   * who they are, from the space roster and the author, and narrows a private chat to its
   * member). Someone with no read state yet had read everything before `seq`; a state that
   * exists keeps its cursor. Does nothing for a chat that does not exist.
   */
  markUnreadForMembers(
    thread: Thread,
    input: { seq: number; recipients: readonly string[] },
  ): Promise<void>;
}

export const THREAD_UNREAD_STORE = defineStore<ThreadUnreadStore>("ThreadUnreadStore");
