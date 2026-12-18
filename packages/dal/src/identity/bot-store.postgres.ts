import type { Db } from "@rakazo/db";
import { Prisma } from "@rakazo/db";
import type { BotRecord, BotStore } from "./bot-store.js";

const JSON_FIELDS = ["instructionHistory", "browserEgress", "historyControls"] as const;

const record = (row: BotRecord): BotRecord => ({
  id: row.id,
  spaceId: row.spaceId,
  userId: row.userId,
  name: row.name,
  description: row.description,
  instructions: row.instructions,
  instructionHistory: row.instructionHistory,
  color: row.color,
  avatarSet: row.avatarSet,
  avatarSetPinned: row.avatarSetPinned,
  notifyOnFinish: row.notifyOnFinish,
  pinned: row.pinned,
  position: row.position,
  sectionId: row.sectionId,
  archivedAt: row.archivedAt,
  parentBotId: row.parentBotId,
  spawnKey: row.spawnKey,
  memoryScope: row.memoryScope,
  screenGeneration: row.screenGeneration,
  computerId: row.computerId,
  computerSwitching: row.computerSwitching,
  browserEgress: row.browserEgress,
  voiceId: row.voiceId,
  autoSpeak: row.autoSpeak,
  modelProvider: row.modelProvider,
  modelId: row.modelId,
  modelCredentialId: row.modelCredentialId,
  thinkingLevel: row.thinkingLevel,
  disabledBuiltinTools: row.disabledBuiltinTools,
  webhookSecretId: row.webhookSecretId,
  teamChatAmbientEnabled: row.teamChatAmbientEnabled,
  teamChatRules: row.teamChatRules,
  crossSpaceCommunication: row.crossSpaceCommunication,
  dailyCheckIns: row.dailyCheckIns,
  fleetManagement: row.fleetManagement,
  replyMode: row.replyMode,
  historySearchDefaultScope: row.historySearchDefaultScope,
  maxParallelThreads: row.maxParallelThreads,
  historyControls: row.historyControls,
  conversationMode: row.conversationMode,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** Drops unset fields, copies arrays, and marks JSON values (null means JSON null, not unset). */
function data(input: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined) continue;
    if ((JSON_FIELDS as readonly string[]).includes(key)) {
      out[key] = value === null ? Prisma.DbNull : (value as Prisma.InputJsonValue);
    } else out[key] = Array.isArray(value) ? [...value] : value;
  }
  return out;
}

/** Today's behaviour behind the interface: the `bots` table. */
export function createPostgresBotStore(prisma: Pick<Db, "bot">): BotStore {
  return {
    async create(input) {
      const fields = data(input);
      try {
        const row = await prisma.bot.create({
          data: fields as unknown as Prisma.BotUncheckedCreateInput,
        });
        return record(row as unknown as BotRecord);
      } catch (error) {
        if ((error as { code?: string }).code === "P2002") return null;
        throw error;
      }
    },
    async get({ spaceId, id }) {
      const row = await prisma.bot.findFirst({ where: { id, spaceId } });
      return row ? record(row as unknown as BotRecord) : null;
    },
    async listForOwner({ spaceId, userId, includeArchived }) {
      const rows = await prisma.bot.findMany({
        where: { spaceId, userId, ...(includeArchived ? {} : { archivedAt: null }) },
        orderBy: { id: "asc" },
      });
      return rows.map((row) => record(row as unknown as BotRecord));
    },
    async update({ spaceId, id, changes }) {
      try {
        const row = await prisma.bot.update({
          where: { id, spaceId },
          data: data(changes) as unknown as Prisma.BotUncheckedUpdateInput,
        });
        return record(row as unknown as BotRecord);
      } catch (error) {
        if ((error as { code?: string }).code === "P2025") return null;
        throw error;
      }
    },
  };
}
