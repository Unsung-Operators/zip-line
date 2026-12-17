import { t } from "@lingui/core/macro";
import type { SubThreadView } from "@rakazo/contracts";
import { clientFeatureEnabled } from "@rakazo/contracts";
import { toast } from "@rakazo/ui-web";
import { useIsMobile } from "@rakazo/ui-web/hooks/use-mobile";
import { useQueries, useQuery } from "@tanstack/react-query";
import { useCallback, useState } from "react";
import { spaceQueries, useSave, useSpaceQueries } from "../../../lib/query/query";
import type { RpcClient } from "../../../lib/query/rpc";
import { rpcForSpace } from "../../../lib/query/rpc";
import { errorText } from "../../../lib/query/user-error";
import type { useOpenSubThread } from "../chat/use-open-sub-thread";
import { orderSidebarThreads } from "./sidebar-threads";

function storageKey(userId: string | null | undefined): string | null {
  return userId ? `rakazo:expanded-bot-threads:${userId}` : null;
}

function readExpanded(key: string | null): Set<string> {
  if (!key) return new Set();
  try {
    const value: unknown = JSON.parse(window.localStorage.getItem(key) ?? "[]");
    return new Set(
      Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [],
    );
  } catch {
    return new Set();
  }
}

/** Which bots have their thread list open; remembered per user. */
function useExpandedThreadBots(userId: string | null | undefined) {
  const key = storageKey(userId);
  const [expanded, setExpanded] = useState(() => readExpanded(key));
  const [loadedFor, setLoadedFor] = useState(key);
  if (loadedFor !== key) {
    setLoadedFor(key);
    setExpanded(readExpanded(key));
  }
  const set = useCallback(
    (botId: string, open: boolean) =>
      setExpanded((previous) => {
        if (previous.has(botId) === open) return previous;
        const next = new Set(previous);
        if (open) next.add(botId);
        else next.delete(botId);
        if (key) {
          try {
            window.localStorage.setItem(key, JSON.stringify([...next]));
          } catch {
            // The list still works without storage.
          }
        }
        return next;
      }),
    [key],
  );
  return { expanded, setExpanded: set };
}

/** The distinct spaces that have bots in the sidebar, in first-seen order. */
export function sidebarThreadSpaces(
  groups: readonly { spaceId: string | null | undefined; bots: readonly { kind: string }[] }[],
): string[] {
  const ids: string[] = [];
  for (const group of groups) {
    if (!group.spaceId || ids.includes(group.spaceId)) continue;
    if (group.bots.some((item) => item.kind === "bot")) ids.push(group.spaceId);
  }
  return ids;
}

/** Open threads by bot across spaces, and the space each thread lives in. */
export function groupOpenThreads(
  perSpace: readonly { spaceId: string; threads: readonly SubThreadView[] | undefined }[],
) {
  const byBot = new Map<string, SubThreadView[]>();
  const spaceOf = new Map<string, string>();
  for (const { spaceId, threads } of perSpace) {
    for (const thread of threads ?? []) {
      if (thread.closedAt !== null || spaceOf.has(thread.threadId)) continue;
      spaceOf.set(thread.threadId, spaceId);
      const list = byBot.get(thread.botId);
      if (list) list.push(thread);
      else byBot.set(thread.botId, [thread]);
    }
  }
  for (const [botId, list] of byBot) byBot.set(botId, orderSidebarThreads(list));
  return { byBot, spaceOf };
}

/**
 * The open threads of every bot, for the sidebar roster, and what a thread's menu does. Off
 * when the deployment switches sub-threads off: nothing is read and no thread control shows.
 */
export function useSidebarThreads({
  userId,
  spaceIds,
  sub,
  openSpaceChat,
}: {
  userId: string | null | undefined;
  /** Spaces with bots in the sidebar; each one's open threads are read in that space. */
  spaceIds: readonly string[];
  sub: Pick<ReturnType<typeof useOpenSubThread>, "subThreadId" | "openSubThread" | "openThreadOf">;
  openSpaceChat: (spaceId: string, path: string) => void;
}) {
  const isMobile = useIsMobile();
  const currentThreadId = sub.subThreadId;
  const queries = useSpaceQueries();
  const me = useQuery(queries.me.queryOptions());
  const enabled = me.isSuccess && clientFeatureEnabled(me.data.features, "sub_threads");
  const reads = spaceIds.map((spaceId) => ({
    spaceId,
    options: spaceQueries(userId ?? null, spaceId).subThreads.listOpen.queryOptions({
      input: {},
      enabled,
      // Running threads change often; new ones can start from a webhook or routine at any time.
      refetchInterval: (query) =>
        query.state.data?.some((thread) => thread.runState) ? 4_000 : 15_000,
    }),
  }));
  const results = useQueries({ queries: reads.map((read) => read.options) });
  const { byBot, spaceOf } = groupOpenThreads(
    reads.map((read, i) => ({ spaceId: read.spaceId, threads: results[i]?.data })),
  );
  const keyOf = (spaceId: string | undefined) =>
    reads.find((read) => read.spaceId === spaceId)?.options.queryKey;
  const staleFor = (spaceId: string | undefined) => {
    const key = keyOf(spaceId);
    return key ? [key] : reads.map((read) => read.options.queryKey);
  };
  const rpcOf = (spaceId: string | undefined, fallback: RpcClient) =>
    spaceId ? rpcForSpace(spaceId) : fallback;
  const { expanded, setExpanded } = useExpandedThreadBots(userId);
  const rename = useSave<{ threadId: string; title: string; spaceId?: string }>({
    save: ({ threadId, title, spaceId }, rpc) =>
      rpcOf(spaceId, rpc).subThreads.rename({ threadId, title }),
    stale: (input) => staleFor(input.spaceId),
    failed: t`Could not rename the thread`,
  });
  const close = useSave<{ threadId: string; spaceId?: string }>({
    save: ({ threadId, spaceId }, rpc) => rpcOf(spaceId, rpc).subThreads.close({ threadId }),
    stale: (input) => staleFor(input.spaceId),
    onSaved: (_saved, { threadId }) => {
      if (threadId === currentThreadId) sub.openSubThread(undefined);
    },
    onFailed: (error) => toast.error(errorText(error, t`Could not close the thread`)),
  });
  const create = useSave<{ spaceId: string; botId: string }, { threadId: string }>({
    save: (input, rpc) => rpcOf(input.spaceId, rpc).subThreads.create({ botId: input.botId }),
    stale: (input) => staleFor(input.spaceId),
    onSaved: (created, input) => {
      setExpanded(input.botId, true);
      sub.openThreadOf(input.botId, created.threadId);
      openSpaceChat(input.spaceId, `/app/${input.botId}`);
    },
    onFailed: (error) => toast.error(errorText(error, t`Could not start a thread`)),
  });
  return {
    enabled,
    byBot,
    expanded,
    setExpanded,
    currentThreadId,
    isMobile,
    /** Opens a thread of a bot: the bot's chat, pointed at the thread. */
    openThread: (spaceId: string, botId: string, threadId: string) => {
      sub.openThreadOf(botId, threadId);
      openSpaceChat(spaceId, `/app/${botId}`);
    },
    /** Back to the main chat, as a click on the bot's row does. */
    openMain: () => sub.openSubThread(undefined),
    rename: (threadId: string, title: string) =>
      rename.run({ threadId, title, spaceId: spaceOf.get(threadId) }),
    close: (threadId: string) => close.run({ threadId, spaceId: spaceOf.get(threadId) }),
    /** Starts an empty thread of a bot, then opens it and shows it in the list. */
    startThread: (spaceId: string, botId: string) => create.run({ spaceId, botId }),
    creating: create.pending,
  };
}
