import type {
  AdapterContext,
  MemoryCommitRequest,
  MemoryEditContext,
  MemoryExportRequest,
  MemoryReadRequest,
  MemoryRemoveRequest,
  MemoryRevision,
  MemorySearchRequest,
  MemorySearchResult,
  MemorySnapshot,
  MemoryStore,
  PortableFile,
} from "@rakazo/adapter-kit";
import { MemoryRevisionConflictError } from "@rakazo/adapter-kit";
import type { MemoryDocumentStore } from "@rakazo/dal";
import { createPostgresMemoryDocumentStore } from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";

/**
 * Bot and user memory is the Space's: every member's runs read and write the same documents.
 * Member memory is one member's own with a private bot, and only reads for that member.
 */
export class MarkdownMemoryStore implements MemoryStore {
  /**
   * The documents live in `documents`: Postgres through `prisma` unless a store for another
   * backend is given.
   */
  constructor(
    prisma: PrismaClient,
    private readonly documents: MemoryDocumentStore = createPostgresMemoryDocumentStore(prisma),
  ) {}

  describe() {
    return {
      id: "markdown",
      contractVersion: "1",
      adapterVersion: "0.1.0",
      capabilities: { search: true, revisions: true, markdownPortable: true },
    };
  }

  async read(request: MemoryReadRequest, context: AdapterContext): Promise<MemorySnapshot> {
    const documents =
      request.scope === "member"
        ? await this.documents.list(context.spaceId, {
            scope: "member",
            ...memberKey(request, context),
            ...(request.path ? { path: request.path } : {}),
          })
        : await this.documents.list(context.spaceId, {
            scope: request.scope,
            ...(request.botId ? { botId: request.botId } : {}),
            ...(request.path ? { path: request.path } : {}),
          });
    return { documents: documents.map(snapshotDocument) };
  }

  async search(
    request: MemorySearchRequest,
    context: AdapterContext,
  ): Promise<MemorySearchResult[]> {
    const documents = await this.documents.list(context.spaceId, {
      ...(request.scope === "all" ? {} : { scope: request.scope }),
      ...(request.botId ? { botId: request.botId } : {}),
    });
    const q = request.query.toLowerCase();
    return documents
      .filter((doc) => doc.content.toLowerCase().includes(q) || doc.path.toLowerCase().includes(q))
      .map((doc) => ({
        path: doc.path,
        snippet: snippet(doc.content, q),
        score: 1,
      }));
  }

  async commit(request: MemoryCommitRequest, context: MemoryEditContext): Promise<MemoryRevision> {
    const doc = await this.documents.commit({
      spaceId: context.spaceId,
      scope: request.scope,
      path: request.path,
      content: request.content,
      userId: context.userId,
      expectedRevision: request.expectedRevision,
      sourceRunId: request.sourceRunId,
      sourceThreadId: request.sourceThreadId,
      ...(request.scope === "member"
        ? memberKey(request, context)
        : {
            botId: request.botId,
            ...(context.manualEdit && request.scope === "bot" && request.botId
              ? { lockedBotCheckUserId: context.userId }
              : {}),
          }),
    });
    if (!doc) throw new MemoryRevisionConflictError();
    return { id: doc.id, path: doc.path, revision: doc.revision, content: doc.content };
  }

  async remove(
    request: MemoryRemoveRequest,
    context: MemoryEditContext,
  ): Promise<{ removed: boolean }> {
    const removed = await this.documents.remove({
      spaceId: context.spaceId,
      scope: request.scope,
      path: request.path,
      ...(request.id ? { id: request.id } : {}),
      ...(request.scope === "member"
        ? memberKey(request, context)
        : {
            botId: request.botId ?? null,
            ...(context.manualEdit && request.scope === "bot" && request.botId
              ? { lockedBotCheckUserId: context.userId }
              : {}),
          }),
    });
    return { removed };
  }

  async *exportMarkdown(
    request: MemoryExportRequest,
    context: AdapterContext,
  ): AsyncIterable<PortableFile> {
    const snapshot = await this.read(
      { scope: request.scope === "all" ? "user" : request.scope, botId: request.botId },
      context,
    );
    for (const doc of snapshot.documents) {
      yield { path: doc.path, content: new TextEncoder().encode(doc.content) };
    }
  }

  async importMarkdown(
    files: AsyncIterable<PortableFile>,
    context: AdapterContext,
  ): Promise<MemoryRevision> {
    let last: MemoryRevision | undefined;
    for await (const file of files) {
      last = await this.commit(
        {
          scope: "user",
          path: file.path,
          content: new TextDecoder().decode(file.content),
        },
        context,
      );
    }
    if (!last) throw new Error("No memory files to import");
    return last;
  }
}

function snapshotDocument(doc: {
  id: string;
  path: string;
  content: string;
  revision: number;
  updatedAt: Date;
}) {
  return {
    id: doc.id,
    path: doc.path,
    content: doc.content,
    revision: doc.revision,
    updatedAt: doc.updatedAt.toISOString(),
  };
}

function memberKey(
  request: { botId?: string; memberUserId?: string },
  context: AdapterContext,
): { botId: string; memberUserId: string } {
  if (!request.botId) throw new Error("Member memory needs its bot");
  return {
    botId: request.botId,
    memberUserId: request.memberUserId ?? context.userId,
  };
}

function snippet(content: string, q: string): string {
  const idx = content.toLowerCase().indexOf(q);
  if (idx < 0) return content.slice(0, 140);
  return content.slice(Math.max(0, idx - 40), idx + q.length + 80);
}
