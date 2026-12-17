import type { HistoryScope, ThreadSearchPage, ThreadSearchPageRequest } from "@rakazo/db";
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
 * Chat-wide scopes (my chats, a bot's chats) are not on this interface yet and stay Postgres-only.
 */
export interface MessageSearchStore {
  searchThreadPage(scope: HistoryScope, page: ThreadSearchPageRequest): Promise<ThreadSearchPage>;
}

export const MESSAGE_SEARCH_STORE = defineStore<MessageSearchStore>("MessageSearchStore");
