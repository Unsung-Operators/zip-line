import type {
  ChatSearchPage,
  ChatSearchPageRequest,
  HistoryScope,
  Prisma,
  ThreadSearchPage,
  ThreadSearchPageRequest,
} from "@rakazo/db";
import { defineStore } from "../types.js";

/** Thrown when a backend cannot honour part of a search scope; it never widens the search. */
export class SearchScopeUnsupportedError extends Error {
  constructor(readonly feature: string) {
    super(`This database backend cannot search with ${feature}.`);
    this.name = "SearchScopeUnsupportedError";
  }
}

/**
 * Full-text search over chat messages (D10, epic #1) without Postgres full-text.
 *
 * `searchThreadPage` is one page of "search this chat": messages of `scope.threadId` whose
 * searchable text has every word of any query (all messages when there are no queries and only
 * `kinds` narrows), newest sequence first, below `page.beforeSeq`, at most `page.limit` rows.
 * Rows are candidates: the history search re-checks the words of rows marked `indexed`.
 * A backend that stopped looking early sets `resumeBeforeSeq`; the caller continues from there.
 *
 * `searchChatsPage` is the offset-paged search: several queries in this chat, or the `my_chats` and
 * `bot` scopes across every chat the run may read, newest first. `offset` skips rows (candidates on
 * Postgres; positions of a message stream on a backend that sets `consumed`, see ChatSearchPage).
 *
 * `searchSpaceMessages` is the message half of the app's content search: messages whose JSON text
 * contains the query (case-insensitive substring), in the chats the member sees and in the open
 * groups named, newest first, in pages. Bot, group, file and routine hits stay with their areas.
 */
export interface MessageSearchStore {
  searchChatsPage(scope: HistoryScope, page: ChatSearchPageRequest): Promise<ChatSearchPage>;
  searchSpaceMessages(
    actor: SpaceSearchActor,
    request: SpaceMessageSearchRequest,
  ): AsyncIterable<SpaceMessageHit[]>;
  searchThreadPage(scope: HistoryScope, page: ThreadSearchPageRequest): Promise<ThreadSearchPage>;
}

export type SpaceSearchActor = { readonly spaceId: string; readonly userId: string };

export type SpaceMessageSearchRequest = {
  /** The text to find, as the member typed it (no wildcard escaping). */
  readonly query: string;
  /** Groups that can be opened; messages of other groups never come back. */
  readonly openGroupIds: readonly string[];
  readonly signal?: AbortSignal;
};

/** A message found by the content search, with the bot or group chat it belongs to. */
export type SpaceMessageHit = {
  id: string;
  threadId: string;
  seq: number;
  blocks: Prisma.JsonValue;
  botId?: string;
  botName?: string;
  groupId?: string;
  groupName?: string;
};

/**
 * The chats a search may read, for a backend that cannot ask a database "which threads can this
 * member see" (DynamoDB: no joins). One entry per chat; the search store never widens past it.
 */
export type SearchableChat = {
  readonly threadId: string;
  /** The bot or group name shown with a hit. */
  readonly name: string;
  /** The bot of a shared chat or the member bot of a private one; null for a group chat. */
  readonly botId: string | null;
  readonly groupId: string | null;
};

type ChatDirectoryRequest = {
  readonly spaceId: string;
  /** `my_chats`/`bot`: the run's bot and requester; `space`: the member whose chats the app shows. */
  readonly botId?: string;
  readonly userId?: string;
  readonly mode: "my_chats" | "bot" | "space";
  /** `space` only: the open groups. */
  readonly openGroupIds?: readonly string[];
};

export interface ChatDirectory {
  /** The readable chats, at most `limit + 1` of them, so a caller can tell the list is too long. */
  chats(request: ChatDirectoryRequest, limit: number): Promise<SearchableChat[]>;
}

export const MESSAGE_SEARCH_STORE = defineStore<MessageSearchStore>("MessageSearchStore");
