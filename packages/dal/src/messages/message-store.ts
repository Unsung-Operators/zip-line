import type { CreateThreadMessageInput, Prisma } from "@rakazo/db";
import { defineStore } from "../types.js";

/**
 * Chat messages (D3, epic #1): append, read, page, edit and pin. A message belongs to one thread
 * and is numbered by that thread's own sequence (`nextMessageSeq`), which only `append` advances.
 *
 * `spaceId` is required on DynamoDB, whose keys are tenant-prefixed; Postgres finds the thread by
 * id (row security scopes the space), so it may be left out there.
 */
export type MessageThreadRef = {
  readonly threadId: string;
  readonly spaceId?: string;
};

/** A message as stored. Attachments are blocks inside `blocks` (image, file, ...), not rows. */
export type StoredMessageRecord = {
  readonly id: string;
  readonly threadId: string;
  readonly seq: number;
  readonly role: string;
  readonly blocks: Prisma.JsonValue;
  readonly botId: string | null;
  readonly authorUserId: string | null;
  readonly replyToMessageId: string | null;
  readonly replyQuote: string | null;
  readonly replyQuotes: Prisma.JsonValue | null;
  readonly runId: string | null;
  readonly clientNonce: string | null;
  readonly pinnedAt: Date | null;
  readonly createdAt: Date;
};

type AppendMessageInput = {
  readonly role: "user" | "bot" | "system";
  readonly blocks: CreateThreadMessageInput["blocks"];
  readonly botId?: string;
  readonly authorUserId?: string;
  readonly replyToMessageId?: string;
  readonly replyQuote?: string;
  readonly replyQuotes?: CreateThreadMessageInput["replyQuotes"];
  readonly runId?: string;
  /** Makes a retried send detectable: a second append with the same nonce is rejected. */
  readonly clientNonce?: string;
};

/** Thrown by `append` when the thread already has a message with that client nonce. */
export class DuplicateClientNonceError extends Error {
  constructor(readonly clientNonce: string) {
    super(`The thread already has a message with client nonce ${clientNonce}.`);
    this.name = "DuplicateClientNonceError";
  }
}

/** What `setPinned` needs from the caller, who owns what a person may see and pin. */
export type PinRules = {
  /** The most messages a thread keeps pinned. */
  readonly limit: number;
  /** Whether this message may be pinned at all. */
  readonly pinnable: (message: StoredMessageRecord) => boolean;
  /** The messages out of `messages` that the chat shows; hidden pins make room for new ones. */
  readonly visible: (messages: StoredMessageRecord[]) => Promise<StoredMessageRecord[]>;
};

export type SetPinnedResult = "ok" | "not_found" | "limit_reached";

export interface MessageStore {
  /** Adds the next message of the thread and returns it. Rejects when the thread is missing. */
  append(thread: MessageThreadRef, input: AppendMessageInput): Promise<StoredMessageRecord>;
  get(thread: MessageThreadRef, messageId: string): Promise<StoredMessageRecord | undefined>;
  /** The thread's messages with these ids, in no particular order; unknown ids are left out. */
  getMany(thread: MessageThreadRef, messageIds: readonly string[]): Promise<StoredMessageRecord[]>;
  findByClientNonce(
    thread: MessageThreadRef,
    clientNonce: string,
  ): Promise<StoredMessageRecord | undefined>;
  /** Newest first: up to `limit` messages with a sequence below `beforeSeq` (all when omitted). */
  listBefore(
    thread: MessageThreadRef,
    options: { beforeSeq?: number; limit: number },
  ): Promise<StoredMessageRecord[]>;
  /** Replaces a message's blocks (an edit). False when the message is not in the thread. */
  setBlocks(
    thread: MessageThreadRef,
    messageId: string,
    blocks: Prisma.InputJsonValue,
  ): Promise<boolean>;
  /** Pinned messages, most recently pinned first (then newest sequence), up to `limit`. */
  listPinned(thread: MessageThreadRef, limit: number): Promise<StoredMessageRecord[]>;
  /**
   * Pins or unpins a message, enforcing the limit atomically with other pins of the thread.
   * Pinning an already pinned message changes nothing. When the limit is full of hidden pins,
   * those are unpinned to make room.
   */
  setPinned(
    thread: MessageThreadRef,
    messageId: string,
    pinned: boolean,
    rules: PinRules,
  ): Promise<SetPinnedResult>;
}

export const MESSAGE_STORE = defineStore<MessageStore>("MessageStore");
