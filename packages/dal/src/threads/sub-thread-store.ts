import type { SubThread } from "@rakazo/db";
import { defineStore } from "../types.js";

/** Who is asking: a sub-thread follows its chat's access, so a private chat is its member's alone. */
type SubThreadActor = { readonly spaceId: string; readonly userId: string };

/**
 * Sub-threads of a bot's chat (D2, epic #1): branches with their own history, optionally started
 * from a message, optionally keyed so repeated work lands in the same thread. Failures are
 * `ClientError`s (NOT_FOUND for a thread the actor cannot see, BAD_REQUEST, CONFLICT).
 */
export interface SubThreadStore {
  /**
   * Starts a sub-thread of a bot's main chat the actor can read, optionally from one of its
   * messages. It copies the parent's member. CONFLICT when the key is taken for that parent.
   */
  create(
    actor: SubThreadActor,
    input: { parentThreadId: string; parentMessageId?: string; key?: string; title?: string },
  ): Promise<SubThread>;
  /** A sub-thread the actor can read. */
  get(actor: SubThreadActor, id: string): Promise<SubThread>;
  /** The sub-threads of one chat, newest first (at most 200); by default only the open ones. */
  list(
    actor: SubThreadActor,
    input: { parentThreadId: string; state?: "open" | "closed" | "all"; key?: string },
  ): Promise<SubThread[]>;
  /** Every open sub-thread of the bots' chats the actor can read, newest first (at most 500). */
  listOpen(actor: SubThreadActor): Promise<SubThread[]>;
  rename(actor: SubThreadActor, id: string, title: string): Promise<SubThread>;
  /** Closing keeps the thread readable by id; it only leaves the default list. */
  close(actor: SubThreadActor, id: string): Promise<SubThread>;
  reopen(actor: SubThreadActor, id: string): Promise<SubThread>;
  /**
   * The sub-thread a routine or an inbound delivery runs in, for a caller that already decided the
   * work may happen in `parentThreadId`. A key finds the thread that holds it or creates it, so two
   * racing events with one key share a thread; no key makes a fresh thread each time.
   */
  openForWork(input: {
    spaceId: string;
    userId: string;
    parentThreadId: string;
    key?: string | null;
    title?: string | null;
  }): Promise<{ id: string; created: boolean }>;
  /** Closes a sub-thread for finished work; a main chat is never closed. True when this call closed it. */
  closeForWork(input: { spaceId: string; threadId: string }): Promise<boolean>;
}

export const SUB_THREAD_STORE = defineStore<SubThreadStore>("SubThreadStore");
