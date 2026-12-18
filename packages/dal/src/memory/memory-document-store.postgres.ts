import type { Db } from "@rakazo/db";
import { assertCanChangeLockedBot, Prisma, withTransactionRetry } from "@rakazo/db";
import type {
  MemoryDocumentRecord,
  MemoryDocumentScope,
  MemoryDocumentStore,
  MemoryRevisionRecord,
} from "./memory-document-store.js";

const ORDER = [{ updatedAt: "desc" }, { path: "asc" }] as const;

type SpaceRow = {
  id: string;
  spaceId: string;
  userId: string;
  botId: string | null;
  scope: string;
  path: string;
  content: string;
  revision: number;
  createdAt: Date;
  updatedAt: Date;
};

type MemberRow = Omit<SpaceRow, "userId" | "scope" | "botId"> & {
  botId: string;
  memberUserId: string;
};

const fromSpaceRow = (row: SpaceRow): MemoryDocumentRecord => ({
  id: row.id,
  spaceId: row.spaceId,
  scope: row.scope as MemoryDocumentScope,
  botId: row.botId,
  memberUserId: null,
  userId: row.userId,
  path: row.path,
  content: row.content,
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

const fromMemberRow = (row: MemberRow): MemoryDocumentRecord => ({
  id: row.id,
  spaceId: row.spaceId,
  scope: "member",
  botId: row.botId,
  memberUserId: row.memberUserId,
  userId: null,
  path: row.path,
  content: row.content,
  revision: row.revision,
  createdAt: row.createdAt,
  updatedAt: row.updatedAt,
});

/** A member's documents are found by bot and member; both are needed. */
function memberKey(input: { spaceId: string; botId?: string | null; memberUserId?: string }): {
  spaceId: string;
  botId: string;
  memberUserId: string;
} {
  if (!input.botId || !input.memberUserId) {
    throw new Error("Member memory needs its bot and its member");
  }
  return { spaceId: input.spaceId, botId: input.botId, memberUserId: input.memberUserId };
}

/**
 * Today's behaviour behind the interface: the `memory_documents` and `memory_revisions` tables,
 * and for `member` documents `member_memory_documents` and `member_memory_revisions`.
 */
export function createPostgresMemoryDocumentStore(prisma: Db): MemoryDocumentStore {
  return {
    async list(spaceId, filter = {}) {
      if (filter.scope === "member") {
        const rows = await prisma.memberMemoryDocument.findMany({
          where: {
            ...memberKey({ spaceId, ...filter }),
            ...(filter.path ? { path: filter.path } : {}),
          },
          orderBy: [...ORDER],
        });
        return rows.map(fromMemberRow);
      }
      const rows = await prisma.memoryDocument.findMany({
        where: {
          spaceId,
          ...(filter.scope ? { scope: filter.scope } : {}),
          ...(filter.botId ? { botId: filter.botId } : {}),
          ...(filter.path ? { path: filter.path } : {}),
        },
        orderBy: [...ORDER],
      });
      return rows.map(fromSpaceRow);
    },
    async commit(input) {
      const source = { sourceRunId: input.sourceRunId, sourceThreadId: input.sourceThreadId };
      const conflict = (existing: { revision: number } | null) =>
        input.expectedRevision !== undefined &&
        (existing?.revision ?? 0) !== input.expectedRevision;
      if (input.scope === "member") {
        const key = memberKey(input);
        return withTransactionRetry(() =>
          prisma.$transaction(
            async (tx) => {
              const existing = await tx.memberMemoryDocument.findFirst({
                where: { ...key, path: input.path },
              });
              if (conflict(existing)) return undefined;
              const doc = existing
                ? await tx.memberMemoryDocument.update({
                    where: { id: existing.id },
                    data: { content: input.content, revision: existing.revision + 1 },
                  })
                : await tx.memberMemoryDocument.create({
                    data: { ...key, path: input.path, content: input.content },
                  });
              await tx.memberMemoryRevision.create({
                data: {
                  documentId: doc.id,
                  revision: doc.revision,
                  content: input.content,
                  ...source,
                },
              });
              return fromMemberRow(doc);
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          ),
        );
      }
      // A save replaces the current content and appends its history atomically.
      // Conflicts retry the whole transaction so revision numbers use fresh state.
      return withTransactionRetry(() =>
        prisma.$transaction(
          async (tx) => {
            if (input.lockedBotCheckUserId && input.scope === "bot" && input.botId) {
              await assertCanChangeLockedBot(
                tx,
                { spaceId: input.spaceId, userId: input.lockedBotCheckUserId },
                input.botId,
              );
            }
            const existing = await tx.memoryDocument.findFirst({
              where: {
                spaceId: input.spaceId,
                scope: input.scope,
                botId: input.botId ?? null,
                path: input.path,
              },
            });
            if (conflict(existing)) return undefined;
            const doc = existing
              ? await tx.memoryDocument.update({
                  where: { id: existing.id },
                  data: { content: input.content, revision: existing.revision + 1 },
                })
              : await tx.memoryDocument.create({
                  data: {
                    spaceId: input.spaceId,
                    userId: input.userId,
                    botId: input.botId,
                    scope: input.scope,
                    path: input.path,
                    content: input.content,
                  },
                });
            await tx.memoryRevision.create({
              data: {
                documentId: doc.id,
                revision: doc.revision,
                content: input.content,
                ...source,
              },
            });
            return fromSpaceRow(doc);
          },
          { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
        ),
      );
    },
    async remove(input) {
      if (input.scope === "member") {
        const { count } = await prisma.memberMemoryDocument.deleteMany({
          where: {
            ...(input.id ? { id: input.id } : {}),
            ...memberKey(input),
            path: input.path,
          },
        });
        return count > 0;
      }
      // Revisions cascade with the document row.
      const remove = (db: Pick<Db, "memoryDocument">) =>
        db.memoryDocument.deleteMany({
          where: {
            ...(input.id ? { id: input.id } : {}),
            spaceId: input.spaceId,
            scope: input.scope,
            botId: input.botId ?? null,
            path: input.path,
          },
        });
      const { botId, lockedBotCheckUserId } = input;
      const { count } =
        lockedBotCheckUserId && input.scope === "bot" && botId
          ? await prisma.$transaction(async (tx) => {
              await assertCanChangeLockedBot(
                tx,
                { spaceId: input.spaceId, userId: lockedBotCheckUserId },
                botId,
              );
              return remove(tx);
            })
          : await remove(prisma);
      return count > 0;
    },
    async listRevisions(spaceId, document) {
      const where = { documentId: document.id, document: { spaceId } };
      const rows: MemoryRevisionRecord[] =
        document.scope === "member"
          ? await prisma.memberMemoryRevision.findMany({ where, orderBy: { revision: "asc" } })
          : await prisma.memoryRevision.findMany({ where, orderBy: { revision: "asc" } });
      return rows.map((row) => ({
        documentId: row.documentId,
        revision: row.revision,
        content: row.content,
        sourceRunId: row.sourceRunId,
        sourceThreadId: row.sourceThreadId,
        createdAt: row.createdAt,
      }));
    },
  };
}
