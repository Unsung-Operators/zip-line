import { defineStore } from "../types.js";

/**
 * Routines (D6, epic #1): a bot's scheduled and event-triggered prompts. The store covers the
 * operations the schedule needs to work with EventBridge Scheduler or a poller alike: read, list,
 * create, patch, remove, find what is due, and move a routine's `nextRunAt` forward exactly once.
 */
export type RoutineThreadMode = "main" | "new" | "keyed";

export type RoutineRecord = {
  readonly id: string;
  readonly spaceId: string;
  readonly botId: string;
  readonly userId: string;
  readonly threadId: string | null;
  readonly name: string;
  readonly prompt: string;
  readonly crons: readonly string[];
  readonly timezone: string;
  readonly active: boolean;
  readonly notify: boolean;
  readonly inChat: boolean;
  readonly historyControls: unknown;
  readonly threadMode: RoutineThreadMode;
  readonly rememberItems: boolean;
  readonly computerPromptHash: string | null;
  readonly webhookEnabled: boolean;
  readonly githubEnabled: boolean;
  readonly messageProvider: string | null;
  readonly emailSenders: string | null;
  readonly eventFilters: unknown;
  readonly modelProvider: string | null;
  readonly modelId: string | null;
  readonly thinkingLevel: string | null;
  readonly watch: unknown;
  readonly watchState: unknown;
  readonly lastRunAt: Date | null;
  readonly nextRunAt: Date | null;
  readonly endsAt: Date | null;
  readonly accountFailures: number;
  readonly failurePausedAt: Date | null;
  readonly failurePaused: boolean;
  readonly resumeOnRestore: boolean;
  /** Set on routines made in a member's private chat; only that member sees them. */
  readonly memberUserId: string | null;
  readonly createdAt: Date;
  readonly updatedAt: Date;
};

type Immutable = "id" | "spaceId" | "createdAt" | "updatedAt";

/** Fields a caller may leave out take the column defaults of today's `routines` table. */
type NewRoutine = Pick<RoutineRecord, "spaceId" | "botId" | "userId" | "name" | "prompt"> &
  Partial<Omit<RoutineRecord, Immutable | "botId" | "userId" | "name" | "prompt">>;

export type RoutinePatch = Partial<Omit<RoutineRecord, Immutable>>;

export type RoutineScope = {
  readonly spaceId: string;
  readonly botId?: string;
  /** A member's private routines; null the shared ones; omitted both. */
  readonly memberUserId?: string | null;
};

export type DueQuery = {
  readonly now: Date;
  /** Milliseconds past `now` to look; default 0. */
  readonly lookahead?: number;
  readonly limit: number;
  readonly cursor?: string;
  /** Leave out routines of Spaces an operator has paused; they wait, due, until it resumes. */
  readonly excludePausedSpaces?: boolean;
};

/**
 * What a routine write may be conditioned on and how it is guarded. A write whose condition does
 * not hold changes nothing and returns undefined, like a missing routine: the caller reads again
 * to tell a conflict from a routine that is gone.
 */
export type RoutineUpdateOptions = {
  /** The write applies only while these still hold (an optimistic fence on a snapshot read). */
  readonly expect?: Partial<
    Pick<
      RoutineRecord,
      | "updatedAt"
      | "modelProvider"
      | "modelId"
      | "thinkingLevel"
      | "nextRunAt"
      | "active"
      | "userId"
      | "endsAt"
    >
  >;
  /** Applies only while the routine's bot is not archived. Backends without that join ignore it. */
  readonly requireActiveBot?: boolean;
  /**
   * The write approves the routine's prompt for the owner's computer afresh: the stored approval
   * is cleared first, so one left by an unchanged prompt does not survive it. Postgres does both
   * in one transaction holding the owner's computer-approval lock (the lock a device change
   * takes); `beforeWrite` runs under that lock, and what it throws leaves the routine unchanged.
   */
  readonly resetComputerPromptHash?: boolean;
  readonly beforeWrite?: () => Promise<void>;
};

/**
 * Runs a routine's deletion must not race with. The routine counts as busy when it has a run in
 * one of `statuses` or, with `updatedAfter`, any run touched after that time. Runs are not a
 * routine store concern: Postgres folds the rule into the delete itself (one statement), and a
 * DynamoDB store asks the `runActivity` loader it was built with, since runs live elsewhere.
 */
export type RunActivityGuard = {
  readonly statuses: readonly string[];
  readonly updatedAfter?: Date;
};

export type RoutineRemoveOptions = {
  /** The delete applies only while these still hold, as for `update`. */
  readonly expect?: RoutineUpdateOptions["expect"];
  /** The delete applies only while the routine has no run matching the guard. */
  readonly noRunActivity?: RunActivityGuard;
};

export interface RoutineStore {
  /**
   * Loaders the backend needs and was built without (DynamoDB: `pausedSpaces`, `spacesOf`,
   * `runActivity`). Absent or empty means complete; `routineStoresFor` refuses to start with any.
   */
  readonly missingLoaders?: readonly string[];
  get(spaceId: string, id: string): Promise<RoutineRecord | undefined>;
  /** Routines of the scope, oldest first (ties by id). */
  list(scope: RoutineScope): Promise<RoutineRecord[]>;
  create(input: NewRoutine): Promise<RoutineRecord>;
  /**
   * Applies the patch and bumps `updatedAt`; undefined when the Space has no such routine or an
   * option's condition does not hold.
   */
  update(
    spaceId: string,
    id: string,
    patch: RoutinePatch,
    options?: RoutineUpdateOptions,
  ): Promise<RoutineRecord | undefined>;
  /** Deletes the routine and returns what was deleted; undefined when the Space has none. */
  remove(spaceId: string, id: string): Promise<RoutineRecord | undefined>;
  /**
   * Deletes the routine and returns what was deleted, only while `options` hold; undefined when
   * the Space has no such routine or a condition fails (the caller reads again to tell which).
   * Where a run-activity guard cannot be answered (a DynamoDB store built without the loader),
   * it throws instead of deleting.
   */
  removeIf(
    spaceId: string,
    id: string,
    options: RoutineRemoveOptions,
  ): Promise<RoutineRecord | undefined>;
  /**
   * Active routines whose end date passed or is set but that have no next run (their schedule
   * ended), across Spaces, earliest end first, at most `limit`. With `quiet`, only those with
   * no run matching the guard. For the sweep that deletes routines stranded by a crash.
   * DynamoDB lists them from a sparse index entry written with the item, so a routine that
   * ended before this existed appears once it is next written.
   */
  listEnded(query: {
    readonly limit: number;
    readonly quiet?: RunActivityGuard;
  }): Promise<RoutineRecord[]>;
  /**
   * The user's routines, across Spaces, whose account backoff counter is above zero. DynamoDB
   * reads the user's Spaces through the `spacesOf` loader it was built with.
   */
  listBackedOff(userId: string): Promise<RoutineRecord[]>;
  /**
   * Active routines whose `nextRunAt` is at or before `now + lookahead`, across Spaces, earliest
   * first (ties by Space and id), one page at a time. Callers run it as the system: it is the one
   * cross-tenant read, for the poller and the reconciler. `nextCursor` is opaque: pass it back
   * unchanged for the next page; it is absent once the scan is over. A page holds `limit` routines
   * unless the scan ended, but a full page may be followed by an empty one.
   */
  listDue(
    query: DueQuery,
  ): Promise<{ readonly items: RoutineRecord[]; readonly nextCursor?: string }>;
  /**
   * Moves a routine on from the run it was due for: sets `lastRunAt` and `nextRunAt` only while
   * `nextRunAt` still equals `expectedNextRunAt`. Two schedulers firing the same run, or a retry
   * of one, advance it once; the loser gets false and must not start a run.
   */
  advance(
    spaceId: string,
    id: string,
    step: {
      readonly expectedNextRunAt: Date;
      readonly nextRunAt: Date | null;
      readonly lastRunAt: Date;
    },
  ): Promise<boolean>;
}

export const ROUTINE_STORE = defineStore<RoutineStore>("RoutineStore");

/** The defaults of the `routines` table, shared by every backend. */
export function routineFromNew(input: NewRoutine, id: string, now: Date): RoutineRecord {
  return {
    threadId: null,
    crons: [],
    timezone: "UTC",
    active: false,
    notify: true,
    inChat: false,
    historyControls: null,
    threadMode: "main",
    rememberItems: false,
    computerPromptHash: null,
    webhookEnabled: false,
    githubEnabled: false,
    messageProvider: null,
    emailSenders: null,
    eventFilters: {},
    modelProvider: null,
    modelId: null,
    thinkingLevel: null,
    watch: null,
    watchState: null,
    lastRunAt: null,
    nextRunAt: null,
    endsAt: null,
    accountFailures: 0,
    failurePausedAt: null,
    failurePaused: false,
    resumeOnRestore: false,
    memberUserId: null,
    ...input,
    id,
    createdAt: now,
    updatedAt: now,
  };
}
