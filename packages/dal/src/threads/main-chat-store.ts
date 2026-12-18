import { defineStore } from "../types.js";

/** How a main chat is found again: a bot's shared chat, a group's chat, or one member's private chat. */
export type MainChatKey =
  | { botId: string }
  | { groupId: string }
  | { memberBotId: string; memberUserId: string };

/**
 * Creating a bot's, a group's and a member's main chats (D10, epic #1). A main chat is a thread
 * that is not a sub-thread: one per shared bot, one per group, one per member of a private bot.
 * Every method is idempotent: a second call returns the chat the first made.
 *
 * The bot and the group themselves are not stored here (they have no DAL store yet); the caller
 * passes the display `name` the chat shows, which is what the cross-chat search lists a hit under.
 * On DynamoDB each creation also writes the chat's search-index item in the same transaction, so a
 * chat is searchable from the moment it exists.
 */
export interface MainChatStore {
  /** A bot's shared chat. `created` is false when it already existed. */
  createBotChat(input: {
    spaceId: string;
    userId: string;
    botId: string;
    name: string;
  }): Promise<{ id: string; created: boolean }>;
  /** A group's chat; `botIds` are the bots in the group at creation. */
  createGroupChat(input: {
    spaceId: string;
    userId: string;
    groupId: string;
    name: string;
    botIds: string[];
  }): Promise<{ id: string; created: boolean }>;
  /** The member's own chat with each private bot, created where missing. Keyed by bot id. */
  ensureMemberChats(input: {
    spaceId: string;
    userId: string;
    bots: Array<{ id: string; name: string }>;
  }): Promise<Map<string, string>>;
  /** The id of an existing main chat, or null. */
  find(spaceId: string, key: MainChatKey): Promise<string | null>;
  /**
   * Keeps the search index in step when a bot or group is renamed, archived or changes members.
   * Postgres derives all of it from live rows, so this does nothing there. A chat with no index
   * item (DynamoDB, created before the index existed) is ignored.
   */
  syncChatIndex(input: {
    spaceId: string;
    threadId: string;
    name?: string;
    archived?: boolean;
    groupBotIds?: string[];
  }): Promise<void>;
}

export const MAIN_CHAT_STORE = defineStore<MainChatStore>("MainChatStore");
