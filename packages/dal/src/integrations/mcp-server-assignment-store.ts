import { defineStore } from "../types.js";

/**
 * A bot's grant to use one of a member's MCP servers (D9, epic #1), with the tools it may call.
 * The grant belongs to the member (`userId`) in one space; the server row itself is not read here.
 */
export type McpServerAssignmentRecord = {
  readonly botId: string;
  readonly serverId: string;
  /** True lets the bot call every tool the server offers, whatever `allowedTools` holds. */
  readonly allowAllTools: boolean;
  /** Tool names the bot may call when `allowAllTools` is false. */
  readonly allowedTools: readonly string[];
};

type Owner = { readonly spaceId: string; readonly userId: string };

export interface McpServerAssignmentStore {
  /** Every server the bot is assigned, with its tool limits. Order is not defined. */
  listForBot(input: Owner & { botId: string }): Promise<McpServerAssignmentRecord[]>;
  /**
   * Gives the bot the server with all tools allowed. A bot that already has it keeps its
   * existing tool limits. Returns the assignment as it stands afterwards.
   */
  assign(input: Owner & { botId: string; serverId: string }): Promise<McpServerAssignmentRecord>;
  /**
   * Copies every assignment of `fromBotId` to `toBotId`, tool limits included (bot duplicate).
   * Servers the target already has are left as they are.
   */
  copyToBot(input: Owner & { fromBotId: string; toBotId: string }): Promise<void>;
}

export const MCP_SERVER_ASSIGNMENT_STORE = defineStore<McpServerAssignmentStore>(
  "McpServerAssignmentStore",
);
