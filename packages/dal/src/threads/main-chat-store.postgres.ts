import type { Db } from "@rakazo/db";
import { ensureMemberThreads } from "@rakazo/db";
import type { MainChatKey, MainChatStore } from "./main-chat-store.js";

const uniqueViolation = (error: unknown) => (error as { code?: string }).code === "P2002";

/** Today's behaviour behind the interface: main chats are `threads` rows. */
export function createPostgresMainChatStore(prisma: Db): MainChatStore {
  const where = (key: MainChatKey) =>
    "botId" in key
      ? { botId: key.botId }
      : "groupId" in key
        ? { groupId: key.groupId }
        : { memberBotId: key.memberBotId, memberUserId: key.memberUserId };

  async function createOnce(
    spaceId: string,
    key: MainChatKey,
    data: { userId: string; botId?: string; groupId?: string },
  ) {
    const existing = await prisma.thread.findFirst({ where: where(key), select: { id: true } });
    if (existing) return { id: existing.id, created: false };
    try {
      const row = await prisma.thread.create({ data: { spaceId, ...data }, select: { id: true } });
      return { id: row.id, created: true };
    } catch (error) {
      if (!uniqueViolation(error)) throw error;
      const raced = await prisma.thread.findFirstOrThrow({
        where: where(key),
        select: { id: true },
      });
      return { id: raced.id, created: false };
    }
  }

  return {
    createBotChat: (input) =>
      createOnce(
        input.spaceId,
        { botId: input.botId },
        { userId: input.userId, botId: input.botId },
      ),
    createGroupChat: (input) =>
      createOnce(
        input.spaceId,
        { groupId: input.groupId },
        { userId: input.userId, groupId: input.groupId },
      ),
    ensureMemberChats: (input) =>
      ensureMemberThreads(prisma, {
        spaceId: input.spaceId,
        userId: input.userId,
        botIds: input.bots.map((bot) => bot.id),
      }),
    async find(spaceId, key) {
      const row = await prisma.thread.findFirst({
        where: { spaceId, ...where(key) },
        select: { id: true },
      });
      return row?.id ?? null;
    },
    // The search reads live rows on Postgres; there is no index to keep.
    async syncChatIndex() {},
  };
}
