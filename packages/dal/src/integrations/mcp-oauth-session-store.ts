import { defineStore } from "../types.js";

/**
 * A pending MCP OAuth sign-in (D9, epic #1): the encrypted authorization state a callback on any
 * API process needs to finish a flow another process started. Short-lived by design.
 */
export type McpOAuthSessionRecord = {
  readonly id: string;
  readonly spaceId: string;
  readonly userId: string;
  readonly serverId: string;
  readonly endpoint: string;
  readonly redirectUri: string;
  /** Opaque ciphertext written by the secret store; this layer never reads it. */
  readonly oauthCiphertext: string;
  readonly botId: string | null;
  readonly createdAt: Date;
};

type CreateMcpOAuthSession = Omit<McpOAuthSessionRecord, "createdAt" | "botId"> & {
  readonly botId?: string | null;
  /** Defaults to now. */
  readonly createdAt?: Date;
};

type Actor = { readonly spaceId: string; readonly userId: string };

export interface McpOAuthSessionStore {
  /** Pending sessions of one actor in one space (the "too many sign-ins" cap). */
  countForActor(actor: Actor): Promise<number>;
  /** Stores a session. The id is unique; a duplicate id throws. */
  create(input: CreateMcpOAuthSession): Promise<void>;
  /**
   * The session when it belongs to this actor and was created at or after `notBefore`;
   * otherwise undefined (a stale session never resolves, whether or not it was swept).
   */
  find(input: Actor & { id: string; notBefore: Date }): Promise<McpOAuthSessionRecord | undefined>;
  /** Deletes the actor's session; true for exactly one caller (replayed callbacks lose). */
  consume(input: Actor & { id: string }): Promise<boolean>;
  /** Deletes a session by id (its pending timer ran out). */
  discard(input: Actor & { id: string }): Promise<void>;
  /** Deletes this actor's pending sessions for one server (disconnect). */
  discardForServer(input: Actor & { serverId: string }): Promise<void>;
  /**
   * Housekeeping: removes sessions created before `cutoff`, in every space. Backends that
   * expire items themselves may do nothing; `find` already refuses stale sessions.
   */
  sweepOlderThan(cutoff: Date): Promise<void>;
}

export const MCP_OAUTH_SESSION_STORE = defineStore<McpOAuthSessionStore>("McpOAuthSessionStore");
