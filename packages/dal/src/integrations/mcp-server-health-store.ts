import { defineStore } from "../types.js";

/**
 * The last launch or discovery outcome of an MCP server (D9, epic #1). It is the operation behind
 * the settings UI's health badge and the connector's "record what just happened" write. The rest
 * of the MCP server row (settings, secrets, assignments) is not on the DAL yet.
 */
type McpServerHealthStatus = "unknown" | "installing" | "ok" | "error";

export type McpServerHealthUpdate = {
  readonly status: McpServerHealthStatus;
  readonly message?: string | null;
  readonly toolCount?: number | null;
};

type McpServerHealthRecord = {
  readonly serverId: string;
  /** Bumped by settings changes; a health result about an older revision is dropped. */
  readonly revision: number;
  readonly status: string;
  readonly message: string | null;
  readonly toolCount: number | null;
  readonly checkedAt: Date | null;
};

type RecordHealthOptions = {
  /** Only record while the server is still at this revision. */
  readonly revision?: number;
  /** When the outcome was observed (default now); an older observation never replaces a newer one. */
  readonly observedAt?: Date;
};

const MCP_HEALTH_MESSAGE_MAX = 2000;

/** The columns a health update writes, shared so both backends store the same thing. */
export function normalizeHealthUpdate(update: McpServerHealthUpdate): {
  status: string;
  message: string | null;
  toolCount: number | null;
} {
  return {
    status: update.status,
    message:
      update.status === "ok" || !update.message
        ? null
        : update.message.slice(0, MCP_HEALTH_MESSAGE_MAX),
    toolCount: update.toolCount ?? null,
  };
}

export interface McpServerHealthStore {
  /**
   * Writes the outcome. Returns false, changing nothing, when the server is gone, is at another
   * revision than `options.revision`, or already holds a newer observation. Never touches the
   * server's revision (a bump would evict live sessions).
   */
  record(
    serverId: string,
    update: McpServerHealthUpdate,
    options?: RecordHealthOptions,
  ): Promise<boolean>;
  /** The server's health, or undefined when the server does not exist. */
  get(serverId: string): Promise<McpServerHealthRecord | undefined>;
}

export const MCP_SERVER_HEALTH_STORE = defineStore<McpServerHealthStore>("McpServerHealthStore");
