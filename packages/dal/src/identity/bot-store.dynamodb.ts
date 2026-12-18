import { randomUUID } from "node:crypto";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, SELF_SORT_KEY, tenantKey } from "../dynamodb/keys.js";
import type { BotRecord, BotStore } from "./bot-store.js";
import {
  batchGetItems,
  firstItemRejected,
  fromMs,
  queryPrefix,
  text,
  updateItem,
} from "./dynamo-support.js";

/**
 * Key design. A bot is one item in its space's tenant: `pk = T#<space>#Bot#<id>`, `sk = #`,
 * `entity = Bot`, with the row's columns as attributes (`instructionHistory`, `browserEgress`,
 * `historyControls` as native maps and lists, dates as epoch ms), `createdAt`, `updatedAt` and
 * `v`. Two kinds of pointer item sit beside it:
 * - `pk = T#<space>#BotOwner#<userId>`, `sk = Bot#<id>` lists the owner's bots;
 * - `pk = T#<space>#BotSpawn#<encoded key>`, `sk = #` claims the `spawnKey` (`botId` inside),
 *   written only for bots that have one.
 * Access patterns:
 * - create: one TransactWriteItems of the claim (when there is a spawn key), the owner pointer and
 *   the bot, each `attribute_not_exists(pk)`; a failed claim means the key is taken and nothing is
 *   written;
 * - get: strongly consistent GetItem of the tenant key, so another space's bot reads as missing;
 * - list for the owner: Query `begins_with(sk, "Bot#")` on the owner partition, BatchGet of the
 *   bots, archived ones filtered out on request;
 * - update: one UpdateItem conditioned on the item existing; the owner, space and spawn key never
 *   change, so the pointers never need rewriting.
 * Not covered: removal and lookups across spaces (a bot's children, a computer's bots).
 */
const ENTITY = "Bot";
const OWNER_ENTITY = "BotOwner";
const SPAWN_ENTITY = "BotSpawn";

const botKey = (spaceId: string, id: string) => ({
  pk: tenantKey(spaceId, ENTITY, id),
  sk: SELF_SORT_KEY,
});
const ownerPk = (spaceId: string, userId: string) => tenantKey(spaceId, OWNER_ENTITY, userId);
const spawnKey = (spaceId: string, key: string) => ({
  pk: tenantKey(spaceId, SPAWN_ENTITY, encodeURIComponent(key)),
  sk: SELF_SORT_KEY,
});

const DATE_FIELDS = ["archivedAt"] as const;

function toStored(fields: Record<string, unknown>): Record<string, unknown> {
  const out = { ...fields };
  for (const field of DATE_FIELDS) {
    const value = out[field];
    if (value instanceof Date) out[field] = value.getTime();
  }
  if (Array.isArray(out.disabledBuiltinTools))
    out.disabledBuiltinTools = [...out.disabledBuiltinTools];
  return out;
}

function toRecord(item: Record<string, unknown>): BotRecord {
  const s = (field: string) => String(item[field]);
  const n = (field: string) =>
    item[field] === null || item[field] === undefined ? null : Number(item[field]);
  const b = (field: string, fallback: boolean) =>
    typeof item[field] === "boolean" ? (item[field] as boolean) : fallback;
  return {
    id: s("id"),
    spaceId: s("spaceId"),
    userId: s("userId"),
    name: s("name"),
    description: text(item.description) ?? "",
    instructions: text(item.instructions) ?? "",
    instructionHistory: item.instructionHistory ?? [],
    color: s("color"),
    avatarSet: text(item.avatarSet) ?? "organic",
    avatarSetPinned: b("avatarSetPinned", false),
    notifyOnFinish: b("notifyOnFinish", true),
    pinned: b("pinned", false),
    position: n("position") ?? 0,
    sectionId: text(item.sectionId),
    archivedAt: fromMs(item.archivedAt),
    parentBotId: text(item.parentBotId),
    spawnKey: text(item.spawnKey),
    memoryScope: text(item.memoryScope),
    screenGeneration: n("screenGeneration") ?? 0,
    computerId: text(item.computerId),
    computerSwitching: b("computerSwitching", false),
    browserEgress: item.browserEgress ?? null,
    voiceId: text(item.voiceId),
    autoSpeak: b("autoSpeak", false),
    modelProvider: text(item.modelProvider),
    modelId: text(item.modelId),
    modelCredentialId: text(item.modelCredentialId),
    thinkingLevel: text(item.thinkingLevel),
    disabledBuiltinTools: Array.isArray(item.disabledBuiltinTools)
      ? item.disabledBuiltinTools.map(String)
      : [],
    webhookSecretId: text(item.webhookSecretId),
    teamChatAmbientEnabled: b("teamChatAmbientEnabled", false),
    teamChatRules: text(item.teamChatRules) ?? "",
    crossSpaceCommunication: b("crossSpaceCommunication", true),
    dailyCheckIns: b("dailyCheckIns", true),
    fleetManagement: b("fleetManagement", true),
    replyMode: text(item.replyMode) ?? "chat",
    historySearchDefaultScope: text(item.historySearchDefaultScope),
    maxParallelThreads: n("maxParallelThreads"),
    historyControls: item.historyControls ?? null,
    conversationMode: text(item.conversationMode) ?? "shared",
    createdAt: new Date(Number(item.createdAt)),
    updatedAt: new Date(Number(item.updatedAt)),
  };
}

export function createDynamoBotStore(handle: DynamoHandle): BotStore {
  return {
    async create(input) {
      const { TransactWriteCommand } = await import("@aws-sdk/lib-dynamodb");
      const { spaceId, userId, ...fields } = input;
      const id = randomUUID().replaceAll("-", "");
      const now = Date.now();
      const defined = Object.fromEntries(
        Object.entries(toStored(fields)).filter(([, value]) => value !== undefined),
      );
      const item = {
        ...botKey(spaceId, id),
        entity: ENTITY,
        v: 0,
        description: "",
        instructions: "",
        instructionHistory: [],
        avatarSet: "organic",
        avatarSetPinned: false,
        notifyOnFinish: true,
        pinned: false,
        position: 0,
        sectionId: null,
        archivedAt: null,
        parentBotId: null,
        spawnKey: null,
        memoryScope: null,
        screenGeneration: 0,
        computerId: null,
        computerSwitching: false,
        browserEgress: null,
        voiceId: null,
        autoSpeak: false,
        modelProvider: null,
        modelId: null,
        modelCredentialId: null,
        thinkingLevel: null,
        disabledBuiltinTools: [],
        webhookSecretId: null,
        teamChatAmbientEnabled: false,
        teamChatRules: "",
        crossSpaceCommunication: true,
        dailyCheckIns: true,
        fleetManagement: true,
        replyMode: "chat",
        historySearchDefaultScope: null,
        maxParallelThreads: null,
        historyControls: null,
        conversationMode: "shared",
        ...defined,
        id,
        spaceId,
        userId,
        createdAt: now,
        updatedAt: now,
      };
      const absent = "attribute_not_exists(pk)";
      const put = (Item: Record<string, unknown>) => ({
        Put: { TableName: handle.table, Item, ConditionExpression: absent },
      });
      const key = typeof item.spawnKey === "string" ? item.spawnKey : null;
      try {
        await handle.doc.send(
          new TransactWriteCommand({
            TransactItems: [
              // The claim goes first, so a rejected first item always means "key taken".
              ...(key
                ? [put({ ...spawnKey(spaceId, key), entity: SPAWN_ENTITY, v: 0, botId: id })]
                : []),
              put({
                pk: ownerPk(spaceId, userId),
                sk: childSortKey("Bot", id),
                entity: OWNER_ENTITY,
                v: 0,
                botId: id,
              }),
              put(item),
            ],
          }),
        );
      } catch (error) {
        if (key && firstItemRejected(error)) return null;
        throw error;
      }
      return toRecord(item);
    },

    async get({ spaceId, id }) {
      const { GetCommand } = await import("@aws-sdk/lib-dynamodb");
      const result = await handle.doc.send(
        new GetCommand({ TableName: handle.table, Key: botKey(spaceId, id), ConsistentRead: true }),
      );
      return result.Item ? toRecord(result.Item) : null;
    },

    async listForOwner({ spaceId, userId, includeArchived }) {
      const pointers = await queryPrefix(handle, ownerPk(spaceId, userId), childSortKey("Bot", ""));
      const items = await batchGetItems(
        handle,
        pointers.map((pointer) => botKey(spaceId, String(pointer.botId))),
      );
      return items
        .map(toRecord)
        .filter((bot) => includeArchived || bot.archivedAt === null)
        .sort((a, b) => a.id.localeCompare(b.id));
    },

    async update({ spaceId, id, changes }) {
      const item = await updateItem(handle, botKey(spaceId, id), toStored(changes), {
        touch: true,
      });
      return item ? toRecord(item) : null;
    },
  };
}
