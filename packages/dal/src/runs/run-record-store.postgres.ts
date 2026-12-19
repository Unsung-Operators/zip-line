import type { Db } from "@rakazo/db";
import type { RunRecord, RunRecordStore } from "./run-record-store.js";

type Row = Awaited<ReturnType<Db["run"]["findFirstOrThrow"]>>;

function toRecord(row: Row): RunRecord {
  return {
    spaceId: row.spaceId,
    id: row.id,
    botId: row.botId,
    threadId: row.threadId,
    taskId: row.taskId,
    userId: row.userId,
    trigger: row.trigger,
    status: row.status,
    error: row.error,
    checkpoint: row.checkpoint,
    runSize: row.runSize,
    clientNonce: row.clientNonce,
    sourceMessageId: row.sourceMessageId,
    routineId: row.routineId,
    modelProvider: row.modelProvider,
    modelId: row.modelId,
    thinkingLevel: row.thinkingLevel,
    modelPinned: row.modelPinned,
    promptVersion: row.promptVersion,
    wakeAt: row.wakeAt,
    firstResponseAt: row.firstResponseAt,
    startedAt: row.startedAt,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

/** Today's behaviour behind the interface: the `runs` table. */
export function createPostgresRunRecordStore(prisma: Db): RunRecordStore {
  const byNonce = async (spaceId: string, clientNonce: string) => {
    const row = await prisma.run.findFirst({ where: { spaceId, clientNonce } });
    return row ? toRecord(row) : undefined;
  };
  return {
    async create(run) {
      try {
        const row = await prisma.run.create({
          data: {
            id: run.runId,
            spaceId: run.spaceId,
            botId: run.botId,
            threadId: run.threadId,
            taskId: run.taskId,
            userId: run.userId,
            trigger: run.trigger,
            status: "queued",
            routineId: run.routineId ?? null,
            wakeAt: run.wakeAt ?? null,
            clientNonce: run.clientNonce ?? null,
            sourceMessageId: run.sourceMessageId ?? null,
            modelProvider: run.modelProvider ?? null,
            modelId: run.modelId ?? null,
            thinkingLevel: run.thinkingLevel ?? null,
            modelPinned: run.modelPinned ?? false,
            promptVersion: run.promptVersion ?? null,
            runSize: run.runSize ?? null,
          },
        });
        return { run: toRecord(row), created: true };
      } catch (error) {
        if ((error as { code?: string }).code === "P2002" && run.clientNonce) {
          const existing = await byNonce(run.spaceId, run.clientNonce);
          if (existing) return { run: existing, created: false };
        }
        throw error;
      }
    },
    async get(ref) {
      const row = await prisma.run.findFirst({ where: { id: ref.runId, spaceId: ref.spaceId } });
      return row ? toRecord(row) : undefined;
    },
    getByNonce: ({ spaceId, clientNonce }) => byNonce(spaceId, clientNonce),
    async update(ref, changes) {
      const result = await prisma.run.updateMany({
        where: { id: ref.runId, spaceId: ref.spaceId },
        data: changes,
      });
      if (result.count !== 1) return undefined;
      const row = await prisma.run.findFirst({ where: { id: ref.runId, spaceId: ref.spaceId } });
      return row ? toRecord(row) : undefined;
    },
    async listByThread({ spaceId, threadId, statuses, limit }) {
      const rows = await prisma.run.findMany({
        where: { spaceId, threadId, ...(statuses ? { status: { in: [...statuses] } } : {}) },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        ...(limit ? { take: limit } : {}),
      });
      return rows.map(toRecord);
    },
  };
}
