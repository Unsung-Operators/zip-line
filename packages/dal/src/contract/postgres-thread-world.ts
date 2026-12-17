import { randomUUID } from "node:crypto";
import { asSystem, createDb, ensureMemberThread, runAsTenant } from "@rakazo/db";
import type { ThreadWorld } from "./thread-world.js";

type Handle = ReturnType<typeof createDb>;
let shared: Handle | undefined;

/** One connection for the whole test file; the file closes it when done. */
export function postgresHandle(databaseUrl: string): Handle {
  shared ??= createDb(databaseUrl);
  return shared;
}

export async function closePostgresHandle(): Promise<void> {
  if (!shared) return;
  await shared.prisma.$disconnect();
  await shared.pool.end();
  shared = undefined;
}

/** Runs each operation of `store` inside `userId`'s tenant context, as a request would. */
export function asMember<T extends object>(store: T, spaceId: string, userId: string): T {
  return new Proxy(store, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== "function") return value;
      return (...args: unknown[]) =>
        runAsTenant({ spaceId, userId }, () => value.apply(target, args));
    },
  });
}

/** A Space with two members, a shared bot and a private bot, as the thread contracts expect. */
export async function createPostgresThreadWorld(handle: Handle): Promise<ThreadWorld> {
  const { prisma } = handle;
  const suffix = randomUUID();
  const ada = `dal-ada-${suffix}`;
  const bea = `dal-bea-${suffix}`;
  const organization = `dal-org-${suffix}`;
  const spaceId = `dal-space-${suffix}`;
  const system = asSystem(prisma);
  const now = new Date();
  for (const id of [ada, bea]) {
    await system.user.create({
      data: { id, name: id.split("-")[1]!, email: `${id}@example.test`, emailVerified: false },
    });
  }
  await system.organization.create({
    data: { id: organization, name: "Dal", slug: organization, createdAt: now },
  });
  await system.space.create({ data: { id: spaceId, organizationId: organization, name: "Dal" } });
  for (const [userId, role] of [
    [ada, "owner"],
    [bea, "member"],
  ] as const) {
    await system.member.create({
      data: { id: randomUUID(), organizationId: organization, userId, role, createdAt: now },
    });
    await system.spaceMember.create({
      data: {
        id: randomUUID(),
        organizationId: organization,
        spaceId,
        userId,
        role,
        createdAt: now,
      },
    });
  }
  const shared = await system.bot.create({
    data: {
      spaceId,
      userId: ada,
      name: "Shared",
      color: "blue",
      thread: { create: { spaceId, userId: ada } },
    },
    include: { thread: true },
  });
  const priv = await system.bot.create({
    data: { spaceId, userId: ada, name: "Private", color: "red", conversationMode: "private" },
  });
  const adaPrivateMain = await ensureMemberThread(system, { spaceId, userId: ada, botId: priv.id });
  const beaPrivateMain = await ensureMemberThread(system, { spaceId, userId: bea, botId: priv.id });
  return {
    spaceId,
    ada,
    bea,
    sharedBotId: shared.id,
    sharedMain: shared.thread!.id,
    adaPrivateMain,
    beaPrivateMain,
    async addMessage(threadId, seq, createdAt = new Date()) {
      const row = await system.message.create({
        data: {
          threadId,
          seq,
          role: "user",
          blocks: [{ kind: "text", text: `message ${seq}` }],
          createdAt,
        },
      });
      await system.thread.update({ where: { id: threadId }, data: { nextMessageSeq: seq + 1 } });
      return row.id;
    },
    async cleanup() {
      await system.space.deleteMany({ where: { id: spaceId } });
      await system.organization.deleteMany({ where: { id: organization } });
      await system.user.deleteMany({ where: { id: { in: [ada, bea] } } });
    },
  };
}
