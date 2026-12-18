import type { Actor } from "@rakazo/contracts";
import type { PrismaClient } from "../generated/prisma/client.js";

/**
 * Whether the member may listen to a thread's live signals: it exists in their Space and is
 * shared or their own private chat. A missing thread is a no, unlike `assertThreadVisible`.
 */
export async function memberMayListenToThread(
  prisma: Pick<PrismaClient, "thread">,
  actor: Pick<Actor, "spaceId" | "userId">,
  threadId: string,
): Promise<boolean> {
  const thread = await prisma.thread.findFirst({
    where: { id: threadId, spaceId: actor.spaceId },
    select: { memberUserId: true },
  });
  return Boolean(thread && (thread.memberUserId == null || thread.memberUserId === actor.userId));
}
