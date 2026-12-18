import {
  asSystem,
  createDb,
  provisionMessagingIdentity,
  runAsSystem,
  runAsTenant,
} from "@rakazo/db";
import { afterAll } from "vitest";
import { describeMessageSearchContract } from "../contract/message-search-contract.js";
import { createPostgresMessageStore } from "../messages/message-store.postgres.js";
import { createPostgresMessageSearchStore } from "./message-search-store.postgres.js";

const databaseUrl = process.env.DATABASE_URL;
const enabled = Boolean(process.env.VERIFY_DATABASE && databaseUrl);
let db: ReturnType<typeof createDb> | undefined;

afterAll(async () => {
  if (!db) return;
  await db.prisma.$disconnect();
  await db.pool.end();
});

describeMessageSearchContract(
  "postgres",
  async () => {
    db ??= createDb(databaseUrl!);
    const { prisma } = db;
    const identity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "sendblue",
        address: `+1557${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
      }),
    );
    const system = asSystem(prisma);
    const thread = await system.thread.findFirstOrThrow({ where: { botId: identity.botId } });
    const other = await system.thread.create({
      data: {
        spaceId: identity.spaceId,
        userId: identity.userId,
        botId: identity.botId,
        parentThreadId: thread.id,
      },
    });
    const foreignIdentity = await runAsSystem("test fixture", () =>
      provisionMessagingIdentity(prisma, {
        provider: "sendblue",
        address: `+1558${String(Date.now()).slice(-7)}${Math.floor(Math.random() * 90 + 10)}`,
      }),
    );
    const foreignThread = await system.thread.findFirstOrThrow({
      where: { botId: foreignIdentity.botId },
    });
    const tenantOf = (spaceId: string) =>
      spaceId === foreignIdentity.spaceId ? foreignIdentity : identity;
    const inTenant = <T>(fn: () => Promise<T>, spaceId = identity.spaceId) =>
      runAsTenant({ spaceId, userId: tenantOf(spaceId).userId }, fn);
    const messages = createPostgresMessageStore(prisma);
    const search = createPostgresMessageSearchStore(prisma);
    const scopeOf = (threadId: string) => ({
      spaceId: identity.spaceId,
      threadId,
      botId: identity.botId,
    });
    const asRun = (scope: ReturnType<typeof scopeOf>) => ({
      ...scope,
      allowMyChats: true,
      requesterUserId: identity.userId,
    });
    return {
      store: {
        searchChatsPage: (scope, page) =>
          inTenant(() => search.searchChatsPage(scope, page), scope.spaceId),
        async *searchSpaceMessages(actor, request) {
          // The tenant context lives in the call, so collect the pages inside it.
          const pages = await inTenant(async () => {
            const collected = [];
            for await (const page of search.searchSpaceMessages(actor, request))
              collected.push(page);
            return collected;
          }, actor.spaceId);
          yield* pages;
        },
        searchThreadPage: (scope, page) => inTenant(() => search.searchThreadPage(scope, page)),
      },
      scope: scopeOf(thread.id),
      otherScope: scopeOf(other.id),
      wide: {
        scope: asRun(scopeOf(thread.id)),
        sibling: scopeOf(other.id),
        foreign: {
          spaceId: foreignIdentity.spaceId,
          threadId: foreignThread.id,
          botId: foreignIdentity.botId,
        },
        actor: { spaceId: identity.spaceId, userId: identity.userId },
      },
      append: (scope, role, blocks) =>
        inTenant(
          () => messages.append({ threadId: scope.threadId }, { role, blocks: blocks as never }),
          scope.spaceId,
        ),
    };
  },
  enabled,
);
