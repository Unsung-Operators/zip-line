import { defineStore } from "../types.js";

/**
 * A bot's own row (D-bots, epic #1): its settings and place in the space. The chat thread, memory,
 * routines, computer and everything else that points at a bot live in their own stores; the ids
 * of the section, parent, computer and model connection are only references.
 */
export type BotRecord = {
  readonly id: string;
  readonly spaceId: string;
  /** The member who owns the bot. */
  readonly userId: string;
  readonly name: string;
  readonly description: string;
  readonly instructions: string;
  readonly instructionHistory: unknown;
  readonly color: string;
  readonly avatarSet: string;
  readonly avatarSetPinned: boolean;
  readonly notifyOnFinish: boolean;
  readonly pinned: boolean;
  readonly position: number;
  readonly sectionId: string | null;
  readonly archivedAt: Date | null;
  readonly parentBotId: string | null;
  /** Unique among the space's bots when set; never changes after creation. */
  readonly spawnKey: string | null;
  readonly memoryScope: string | null;
  readonly screenGeneration: number;
  readonly computerId: string | null;
  readonly computerSwitching: boolean;
  readonly browserEgress: unknown;
  readonly voiceId: string | null;
  readonly autoSpeak: boolean;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly modelCredentialId: string | null;
  readonly thinkingLevel: string | null;
  readonly disabledBuiltinTools: readonly string[];
  readonly webhookSecretId: string | null;
  readonly teamChatAmbientEnabled: boolean;
  readonly teamChatRules: string;
  readonly crossSpaceCommunication: boolean;
  readonly dailyCheckIns: boolean;
  readonly fleetManagement: boolean;
  readonly replyMode: string;
  readonly historySearchDefaultScope: string | null;
  readonly maxParallelThreads: number | null;
  readonly historyControls: unknown;
  readonly conversationMode: string;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type Immutable = "id" | "spaceId" | "userId" | "spawnKey" | "createdAt" | "updatedAt";

/** The fields a new bot may set; omitted ones take the column defaults. */
export type BotCreate = Pick<BotRecord, "spaceId" | "userId" | "name" | "color"> &
  Partial<Omit<BotRecord, Immutable | "name" | "color">> & {
    readonly spawnKey?: string | null;
  };

/** The fields `update` can change. The space, owner and spawn key stay as created. */
export type BotChanges = Partial<Omit<BotRecord, Immutable>>;

export interface BotStore {
  /**
   * Adds the bot row only (no chat thread, no memory). Returns null, writing nothing, when the
   * space already has a bot with this `spawnKey`.
   */
  create(input: BotCreate): Promise<BotRecord | null>;
  /** The space's bot, or null when it is missing or in another space. */
  get(input: { spaceId: string; id: string }): Promise<BotRecord | null>;
  /**
   * The owner's bots in the space, ordered by id. Archived bots are left out unless
   * `includeArchived`.
   */
  listForOwner(input: {
    spaceId: string;
    userId: string;
    includeArchived?: boolean;
  }): Promise<BotRecord[]>;
  /** Applies the changes and refreshes `updatedAt`; null when the bot is missing. */
  update(input: { spaceId: string; id: string; changes: BotChanges }): Promise<BotRecord | null>;
}

export const BOT_STORE = defineStore<BotStore>("BotStore");
