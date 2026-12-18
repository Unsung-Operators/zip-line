import { defineStore } from "../types.js";

/**
 * Where a memory document lives: `bot` and `user` documents are the space's, shared by every
 * member's runs; `member` documents are one member's own with a private bot.
 */
export type MemoryDocumentScope = "bot" | "user" | "member";

/** One memory document (D8, epic #1). Every operation takes the space and only sees its documents. */
export type MemoryDocumentRecord = {
  readonly id: string;
  readonly spaceId: string;
  readonly scope: MemoryDocumentScope;
  readonly botId: string | null;
  /** Set on `member` documents: the member they belong to. */
  readonly memberUserId: string | null;
  /** Who made the document; `member` documents have no separate creator. */
  readonly userId: string | null;
  readonly path: string;
  readonly content: string;
  /** Starts at 1 and goes up by one on every save. */
  readonly revision: number;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

/** One saved state of a document: what it said at `revision`, and the run that saved it. */
export type MemoryRevisionRecord = {
  readonly documentId: string;
  readonly revision: number;
  readonly content: string;
  readonly sourceRunId: string | null;
  readonly sourceThreadId: string | null;
  readonly createdAt: Date;
};

/** Which documents to list. `undefined` fields do not narrow the list. */
export type MemoryDocumentFilter = {
  /** One scope; every `bot` and `user` document when left out (`member` ones need `scope`). */
  readonly scope?: MemoryDocumentScope;
  readonly botId?: string;
  /** Needed for `member` documents, with `botId`. */
  readonly memberUserId?: string;
  readonly path?: string;
};

export type MemoryDocumentTarget = {
  readonly spaceId: string;
  readonly scope: MemoryDocumentScope;
  readonly botId?: string | null;
  /** Needed for `member` documents, with `botId`. */
  readonly memberUserId?: string;
  readonly path: string;
};

type MemoryDocumentWrite = MemoryDocumentTarget & {
  readonly content: string;
  /** Who made the document if this save creates it; unused for `member` documents. */
  readonly userId: string;
  /** The revision the caller built on (0 for none); a different live one makes the save fail. */
  readonly expectedRevision?: number;
  readonly sourceRunId?: string | null;
  readonly sourceThreadId?: string | null;
  /**
   * A person editing a bot's memory by hand: the save first checks that this user may change the
   * (locked) bot. Only backends that keep the bot row enforce it; the others leave it to the caller.
   */
  readonly lockedBotCheckUserId?: string;
};

type MemoryDocumentRemoval = MemoryDocumentTarget & {
  /** Only a document with this id. */
  readonly id?: string;
  /** See `MemoryDocumentWrite.lockedBotCheckUserId`. */
  readonly lockedBotCheckUserId?: string;
};

export interface MemoryDocumentStore {
  /** The documents that match, most recently updated first (ties: path order). */
  list(spaceId: string, filter?: MemoryDocumentFilter): Promise<MemoryDocumentRecord[]>;
  /**
   * Saves the content as the document's next revision (revision 1 when it is new) and records that
   * revision, as one write. Undefined when `expectedRevision` is no longer the live revision.
   */
  commit(input: MemoryDocumentWrite): Promise<MemoryDocumentRecord | undefined>;
  /** Deletes the document and its revisions; false when nothing matched. */
  remove(input: MemoryDocumentRemoval): Promise<boolean>;
  /** The revisions of a document, oldest first; empty when the space has no such document. */
  listRevisions(
    spaceId: string,
    document: { readonly id: string; readonly scope: MemoryDocumentScope },
  ): Promise<MemoryRevisionRecord[]>;
}

export const MEMORY_DOCUMENT_STORE = defineStore<MemoryDocumentStore>("MemoryDocumentStore");
