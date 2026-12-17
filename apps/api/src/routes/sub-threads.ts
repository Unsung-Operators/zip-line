import { assertFeatureEnabled } from "@rakazo/adapters";
import type { Actor, SubThreadView } from "@rakazo/contracts";
import { clientFeatureEnabled } from "@rakazo/contracts";
import type { SubThread } from "@rakazo/db";
import { subThreadRunStates } from "@rakazo/db";
import { subThreadStore, threadHistory } from "../threads/thread-stores.js";
import { resolveThreadTarget } from "../threads/thread-target.js";
import type { RouterContext } from "./context.js";

function view(
  thread: SubThread,
  runState?: "running" | "queued",
  lastActivityAt?: Date,
): SubThreadView {
  return {
    threadId: thread.id,
    botId: thread.botId,
    parentThreadId: thread.parentThreadId,
    parentMessageId: thread.parentMessageId,
    key: thread.key,
    title: thread.title,
    closedAt: thread.closedAt?.toISOString() ?? null,
    createdAt: thread.createdAt.toISOString(),
    messageCount: thread.messageCount,
    ...(runState ? { runState } : {}),
    ...(lastActivityAt ? { lastActivityAt: lastActivityAt.toISOString() } : {}),
  };
}

/** Sub-threads follow their chat's access: the caller must reach the bot and, if private, own it. */
export function subThreadsRoutes(ctx: RouterContext) {
  const { deps, authed } = ctx;
  const { prisma } = deps;
  const threads = subThreadStore(deps);
  const history = threadHistory(deps);
  /** Reads a sub-thread, refusing one whose bot the caller can no longer reach. */
  const reachable = async (actor: Actor, threadId: string) => {
    assertFeatureEnabled("sub_threads");
    const thread = await threads.get(actor, threadId);
    await resolveThreadTarget(prisma, actor, { botId: thread.botId });
    return thread;
  };
  return {
    subThreads: {
      create: authed.subThreads.create.handler(async ({ context, input }) => {
        assertFeatureEnabled("sub_threads");
        if (input.key !== undefined) assertFeatureEnabled("thread_keys");
        const { actor } = context;
        const parent = await resolveThreadTarget(prisma, actor, { botId: input.botId });
        return view(
          await threads.create(actor, {
            parentThreadId: parent.threadId,
            parentMessageId: input.parentMessageId,
            key: input.key,
            title: input.title,
          }),
        );
      }),
      list: authed.subThreads.list.handler(async ({ context, input }) => {
        assertFeatureEnabled("sub_threads");
        if (input.key !== undefined) assertFeatureEnabled("thread_keys");
        const parent = await resolveThreadTarget(prisma, context.actor, { botId: input.botId });
        const listed = await threads.list(context.actor, {
          parentThreadId: parent.threadId,
          state: input.state,
          key: input.key,
        });
        // Running and queued status belongs to parallel threads: off, the list is as before.
        const states = !clientFeatureEnabled(deps.env?.features, "parallel_threads")
          ? new Map<string, "running" | "queued">()
          : await subThreadRunStates(
              prisma,
              listed.map((thread) => thread.id),
            );
        const activity = await history.lastActivity(
          context.actor.spaceId,
          listed.map((thread) => thread.id),
        );
        return listed.map((thread) => view(thread, states.get(thread.id), activity.get(thread.id)));
      }),
      listOpen: authed.subThreads.listOpen.handler(async ({ context }) => {
        assertFeatureEnabled("sub_threads");
        const open = await threads.listOpen(context.actor);
        const states = !clientFeatureEnabled(deps.env?.features, "parallel_threads")
          ? new Map<string, "running" | "queued">()
          : await subThreadRunStates(
              prisma,
              open.map((thread) => thread.id),
            );
        return open.map((thread) => view(thread, states.get(thread.id)));
      }),
      get: authed.subThreads.get.handler(async ({ context, input }) =>
        view(await reachable(context.actor, input.threadId)),
      ),
      rename: authed.subThreads.rename.handler(async ({ context, input }) => {
        await reachable(context.actor, input.threadId);
        return view(await threads.rename(context.actor, input.threadId, input.title));
      }),
      close: authed.subThreads.close.handler(async ({ context, input }) => {
        await reachable(context.actor, input.threadId);
        return view(await threads.close(context.actor, input.threadId));
      }),
      reopen: authed.subThreads.reopen.handler(async ({ context, input }) => {
        await reachable(context.actor, input.threadId);
        return view(await threads.reopen(context.actor, input.threadId));
      }),
    },
  };
}
