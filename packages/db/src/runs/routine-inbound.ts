import type { Prisma, PrismaClient } from "../generated/prisma/client.js";

/**
 * The Postgres queries behind the routines an inbound delivery (webhook, GitHub, email, chat
 * message) may start, for callers that move onto the RoutineStore (`DAL_ROUTINES_APPROVALS`).
 * With the flag off they are the queries those callers ran before; with it on,
 * `inboundMemberThreadOwned` supplies the bot and thread fact the store cannot filter on.
 */
export type InboundTarget = { spaceId: string; botId: string; userId: string; threadId: string };

/** Which routines a delivery wakes: the trigger column that must be set. */
export type InboundTrigger =
  | { kind: "webhook" }
  | { kind: "github" }
  | { kind: "message"; provider: string }
  | { kind: "email"; senders: readonly string[] };

/** The routines that may ride on a delivery run as the target's person: theirs, shared or in their own private chat. */
export function inboundRoutineOwnerWhere(
  userId: string,
  threadId: string,
): Prisma.RoutineWhereInput {
  return {
    userId,
    OR: [
      { memberUserId: null },
      {
        memberUserId: userId,
        bot: {
          conversationMode: "private",
          memberThreads: { some: { id: threadId, memberUserId: userId } },
        },
      },
    ],
  };
}

const triggerWhere = (trigger: InboundTrigger): Prisma.RoutineWhereInput => {
  switch (trigger.kind) {
    case "webhook":
      return { webhookEnabled: true };
    case "github":
      return { githubEnabled: true };
    case "message":
      return { messageProvider: trigger.provider };
    case "email":
      return { emailSenders: { in: [...trigger.senders] } };
  }
};

export function findInboundRoutineRows(
  prisma: Pick<PrismaClient, "routine">,
  target: InboundTarget,
  trigger: InboundTrigger,
) {
  return prisma.routine.findMany({
    where: {
      botId: target.botId,
      spaceId: target.spaceId,
      ...inboundRoutineOwnerWhere(target.userId, target.threadId),
      active: true,
      ...triggerWhere(trigger),
    },
    select: {
      id: true,
      name: true,
      prompt: true,
      modelProvider: true,
      modelId: true,
      thinkingLevel: true,
      eventFilters: true,
      memberUserId: true,
      threadMode: true,
    },
    orderBy: { updatedAt: "desc" },
  });
}

/** Whether the bot is private and this thread is the member's own chat with it. */
export async function inboundMemberThreadOwned(
  prisma: Pick<PrismaClient, "bot">,
  target: InboundTarget,
): Promise<boolean> {
  const bot = await prisma.bot.findFirst({
    where: {
      id: target.botId,
      spaceId: target.spaceId,
      conversationMode: "private",
      memberThreads: { some: { id: target.threadId, memberUserId: target.userId } },
    },
    select: { id: true },
  });
  return bot !== null;
}
