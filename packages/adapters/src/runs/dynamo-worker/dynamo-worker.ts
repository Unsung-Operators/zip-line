import { isOneShotRoutineCrons, nextRoutineRunDateAcross } from "@rakazo/core";
import type {
  BotStore,
  DynamoThreadEvents,
  MainChatStore,
  RoutineRecord,
  RoutineStore,
  RunRecordStore,
  RunRef,
  RunSweeper,
  SubThreadStore,
} from "@rakazo/dal";
import { DynamoChatUnsupportedError } from "@rakazo/dal";
import { getLogger } from "@rakazo/logging";

/** The stores and services of the DynamoDB worker (epic #1); nothing here is Prisma. */
interface DynamoWorkerDeps {
  sweeper: RunSweeper;
  runs: RunRecordStore;
  routines: RoutineStore;
  bots: BotStore;
  mainChats: MainChatStore;
  subThreads: SubThreadStore;
  events: Pick<DynamoThreadEvents, "sendRoutineMessage">;
  /** Hands a run to the executor of its size tier (the bus), or throws; the caller retries. */
  startRun: (run: RunRef & { size?: string }) => Promise<void>;
  now?: () => Date;
  /** How many overdue runs and due routines one pass takes; the next pass takes the rest. */
  passLimit?: number;
  /** A queued run younger than this is not yet overdue (its executor may be starting). */
  graceMs?: number;
}

type RoutineOutcome = "fired" | "skipped" | "busy";

type ReconcileResult = {
  runsStarted: number;
  routinesFired: number;
  routinesBusy: number;
  routinesSkipped: number;
  failures: number;
};

const DEFAULT_PASS_LIMIT = 50;
const ROUTINE_PAGE = 25;

/**
 * Routines, wakeups and the reconciler on DynamoDB (D6 and D1, epic #1), the work of the
 * `-worker` Lambda. Everything is idempotent, so a message delivered twice, or two passes
 * overlapping, change nothing the first did not:
 *
 * - A run handed to its executor twice is claimed once (the lease store's conditional write).
 * - A routine occurrence sends its message under the nonce `routine:<id>:<scheduledAt>`, so a
 *   replay finds the same message and run; the routine moves on with `advance`, which only one
 *   caller wins.
 */
export function createDynamoWorker(deps: DynamoWorkerDeps) {
  const now = deps.now ?? (() => new Date());
  const passLimit = deps.passLimit ?? DEFAULT_PASS_LIMIT;
  const log = getLogger();

  async function handOver(ref: RunRef): Promise<void> {
    const record = await deps.runs.get(ref);
    if (!record) return;
    await deps.startRun({ ...ref, ...(record.runSize ? { size: record.runSize } : {}) });
  }

  /**
   * Starts a due routine's run. It does not move the routine on when the bot is still working
   * (the occurrence is tried again next pass) and skips occurrences it cannot run at all.
   */
  async function fireRoutine(routine: RoutineRecord): Promise<RoutineOutcome> {
    const { spaceId, id } = routine;
    const scheduledAt = routine.nextRunAt;
    if (!routine.active || !scheduledAt) return "skipped";
    // A change trigger needs its own check before a run; until that is ported it is left alone.
    if (routine.watch != null) return "skipped";
    const at = now();
    const bot = await deps.bots.get({ spaceId, id: routine.botId });
    if (!bot || bot.archivedAt) {
      // Archiving pauses a bot's routines; the restore turns them back on.
      await deps.routines.update(spaceId, id, {
        active: false,
        nextRunAt: null,
        resumeOnRestore: true,
      });
      return "skipped";
    }
    const next = (() => {
      if (isOneShotRoutineCrons([...routine.crons])) return null;
      const after = nextRoutineRunDateAcross([...routine.crons], scheduledAt, at, routine.timezone);
      return after && routine.endsAt && after > routine.endsAt ? null : after;
    })();
    const moveOn = async () => {
      const moved = await deps.routines.advance(spaceId, id, {
        expectedNextRunAt: scheduledAt,
        nextRunAt: next,
        lastRunAt: at,
      });
      // The last occurrence turns the routine off, as a one-time routine does on Postgres.
      if (moved && !next) await deps.routines.update(spaceId, id, { active: false });
    };
    if (routine.endsAt && scheduledAt > routine.endsAt) {
      await moveOn();
      return "skipped";
    }
    const parent =
      routine.threadId ?? (await deps.mainChats.find(spaceId, { botId: routine.botId }));
    if (!parent) {
      await moveOn();
      return "skipped";
    }
    const threadId =
      routine.threadMode === "main"
        ? parent
        : (
            await deps.subThreads.openForWork({
              spaceId,
              userId: routine.userId,
              parentThreadId: parent,
              key: routine.threadMode === "keyed" ? routine.id : null,
              title: routine.name,
            })
          ).id;
    let sent: Awaited<ReturnType<DynamoThreadEvents["sendRoutineMessage"]>>;
    try {
      sent = await deps.events.sendRoutineMessage({
        spaceId,
        threadId,
        botId: routine.botId,
        userId: routine.userId,
        blocks: [{ kind: "text", text: routine.prompt }],
        prompt: routine.prompt,
        clientNonce: `routine:${id}:${scheduledAt.getTime()}`,
        routineId: id,
        ...(routine.modelProvider && routine.modelId
          ? {
              modelPin: {
                modelProvider: routine.modelProvider,
                modelId: routine.modelId,
                thinkingLevel: routine.thinkingLevel,
              },
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof DynamoChatUnsupportedError) return "busy";
      throw error;
    }
    if (sent.runId) await handOver({ spaceId, runId: sent.runId });
    await moveOn();
    return "fired";
  }

  /** A timer or job named a routine occurrence; it runs only while that occurrence is still due. */
  async function wakeRoutine(input: {
    spaceId: string;
    routineId: string;
    scheduledFor: string;
  }): Promise<RoutineOutcome> {
    const routine = await deps.routines.get(input.spaceId, input.routineId);
    if (
      !routine?.active ||
      routine.nextRunAt?.toISOString() !== new Date(input.scheduledFor).toISOString() ||
      routine.nextRunAt > now()
    ) {
      return "skipped";
    }
    return fireRoutine(routine);
  }

  /**
   * One reconciliation pass: runs nobody is working on go back to an executor, and routines that
   * are due start. A failure on one item is logged and counted; the rest still go.
   */
  async function reconcile(): Promise<ReconcileResult> {
    const result: ReconcileResult = {
      runsStarted: 0,
      routinesFired: 0,
      routinesBusy: 0,
      routinesSkipped: 0,
      failures: 0,
    };
    const guarded = async (what: string, work: () => Promise<void>) => {
      try {
        await work();
      } catch (error) {
        result.failures++;
        log.error(`dynamo worker: ${what} failed`, error);
      }
    };
    const { due, expired } = await deps.sweeper.listOverdue({
      now: now(),
      graceMs: deps.graceMs,
      limit: passLimit,
    });
    const seen = new Set<string>();
    for (const ref of [...expired, ...due]) {
      const key = `${ref.spaceId}/${ref.runId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      await guarded(`restart run ${ref.runId}`, async () => {
        await handOver(ref);
        result.runsStarted++;
      });
    }
    let cursor: string | undefined;
    let taken = 0;
    do {
      const page = await deps.routines.listDue({
        now: now(),
        limit: ROUTINE_PAGE,
        excludePausedSpaces: true,
        ...(cursor ? { cursor } : {}),
      });
      for (const routine of page.items) {
        if (taken++ >= passLimit) break;
        await guarded(`routine ${routine.id}`, async () => {
          const outcome = await fireRoutine(routine);
          if (outcome === "fired") result.routinesFired++;
          else if (outcome === "busy") result.routinesBusy++;
          else result.routinesSkipped++;
        });
      }
      cursor = taken < passLimit ? page.nextCursor : undefined;
    } while (cursor);
    return result;
  }

  return { reconcile, wakeRoutine, handOver, fireRoutine };
}
