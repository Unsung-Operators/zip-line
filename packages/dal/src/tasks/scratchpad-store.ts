import { defineStore } from "../types.js";

/**
 * A bot's scratchpad: the short list of open work it keeps for itself (D6, epic #1). Items belong
 * to a scope: the bot's shared scratchpad in a space (`memberUserId: null`), or one member's own
 * notes from a private chat. Every operation takes the scope and only ever sees its items, so an
 * id from another bot, space or member finds nothing.
 */
export type ScratchpadScope = {
  readonly spaceId: string;
  readonly botId: string;
  /** A member's private chat keeps its own notes; null is the bot's shared scratchpad. */
  readonly memberUserId: string | null;
};

export type ScratchpadItemRecord = {
  readonly id: string;
  readonly botId: string;
  readonly title: string;
  /** The stored status string; callers coerce it to open, parked or done. */
  readonly status: string;
  readonly notes: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type NewScratchpadItem = {
  /** The user whose action created the item (kept for audit; not part of the scope). */
  readonly userId: string;
  readonly title: string;
  readonly status: string;
  readonly notes: string;
};

export type ScratchpadItemPatch = {
  readonly title?: string;
  readonly status?: string;
  readonly notes?: string;
};

export interface ScratchpadStore {
  /** Items of the scope, most recently updated first (ties: newest created first). */
  list(
    scope: ScratchpadScope,
    options?: { readonly statuses?: readonly string[] },
  ): Promise<ScratchpadItemRecord[]>;
  /** How many items of the scope have `status`. */
  count(scope: ScratchpadScope, status: string): Promise<number>;
  /** The item, or undefined when the scope has no item with that id. */
  get(scope: ScratchpadScope, id: string): Promise<ScratchpadItemRecord | undefined>;
  create(scope: ScratchpadScope, input: NewScratchpadItem): Promise<ScratchpadItemRecord>;
  /** Applies the patch and bumps `updatedAt`; undefined when the scope has no such item. */
  update(
    scope: ScratchpadScope,
    id: string,
    patch: ScratchpadItemPatch,
  ): Promise<ScratchpadItemRecord | undefined>;
  /** Deletes the item and returns what was deleted; undefined when the scope has no such item. */
  remove(scope: ScratchpadScope, id: string): Promise<ScratchpadItemRecord | undefined>;
}

export const SCRATCHPAD_STORE = defineStore<ScratchpadStore>("ScratchpadStore");
