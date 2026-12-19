import type { ActionApprovalRule } from "@rakazo/core";
import type {
  ApprovalRuleStore,
  BotStore,
  MainChatStore,
  RoutineRecord,
  RoutineStore,
} from "@rakazo/dal";
import type { InboundTarget, InboundTrigger, PrismaClient } from "@rakazo/db";
import {
  approvalRuleOwner,
  createRoutineData,
  deleteRoutineById,
  findActorRoutineRow,
  findInboundRoutineRows,
  findRoutineRow,
  inboundMemberThreadOwned,
  listActorRoutineRows,
  listApprovalRules,
  listDueRoutineRows,
  Prisma,
  readRoutineOwner,
  readRoutinePrompt,
  readRoutineSchedule,
  routinesVisibleTo,
} from "@rakazo/db";

/**
 * The routine and approval-rule stores of a deployment that sets `DAL_ROUTINES_APPROVALS`. Unset,
 * every read below runs today's Prisma query unchanged.
 */
export type RoutineStores = {
  routines?: RoutineStore;
  approvalRules?: ApprovalRuleStore;
  /** With `mainChats`, answer whether a thread is a member's own private chat without Prisma. */
  bots?: BotStore;
  mainChats?: MainChatStore;
};

let stores: RoutineStores = {};

/** Set once at startup by the API; undefined keeps Prisma. */
export function useRoutineStores(next: RoutineStores | undefined) {
  stores = next ?? {};
}

type Reader = Pick<PrismaClient, "routine">;

/** The routine's author, or null when it is gone. */
export async function routineOwnerId(
  prisma: Reader,
  routine: { id: string; spaceId?: string },
): Promise<string | null> {
  if (stores.routines && routine.spaceId)
    return (await stores.routines.get(routine.spaceId, routine.id))?.userId ?? null;
  return (await readRoutineOwner(prisma, routine.id))?.userId ?? null;
}

type RoutineScheduleView = Pick<
  RoutineRecord,
  "name" | "timezone" | "watch" | "endsAt" | "active" | "nextRunAt"
> & { crons: string[] };

/** What a routine's run is told about its schedule, or null when the routine is gone. */
export async function routineScheduleView(
  prisma: Reader,
  routine: { id: string; spaceId: string },
): Promise<RoutineScheduleView | null> {
  if (stores.routines) {
    const row = await stores.routines.get(routine.spaceId, routine.id);
    return row
      ? {
          name: row.name,
          timezone: row.timezone,
          crons: [...row.crons],
          watch: row.watch,
          endsAt: row.endsAt,
          active: row.active,
          nextRunAt: row.nextRunAt,
        }
      : null;
  }
  return readRoutineSchedule(prisma, routine.id);
}

/** The prompt of a routine of this bot in this Space (in the group thread when one is given). */
export async function routinePromptOf(
  prisma: Reader,
  target: { id: string; spaceId: string; botId: string; threadId?: string | null },
): Promise<{ prompt: string } | null> {
  if (stores.routines) {
    const row = await stores.routines.get(target.spaceId, target.id);
    if (!row || row.botId !== target.botId) return null;
    if (target.threadId && row.threadId !== target.threadId) return null;
    return { prompt: row.prompt };
  }
  return readRoutinePrompt(prisma, target);
}

/**
 * The approval rules that apply to a member in a Space, oldest first: from the ApprovalRuleStore
 * when it is set, else the Postgres tables.
 */
export async function approvalRulesOf(
  prisma: PrismaClient,
  scope: { userId: string; spaceId: string },
) {
  // The records carry a Date where the contract's rule names a string, as Prisma's rows always did.
  const rules = stores.approvalRules
    ? await stores.approvalRules.list(await approvalRuleOwner(prisma, scope))
    : await listApprovalRules(prisma, scope);
  return rules as unknown as ActionApprovalRule[];
}

type RoutineRow = Prisma.RoutineGetPayload<object>;

/** A store record in the shape of the Prisma row every caller reads (same fields; JSON columns unknown). */
const asRow = (record: RoutineRecord) => record as unknown as RoutineRow;

type RoutineActor = { spaceId: string; userId: string };
type ActorDb = Pick<PrismaClient, "routine" | "bot" | "thread">;

/** One routine in the actor's Space that the actor may see, or null (`activeBotOnly`: and whose bot is not archived). */
export async function findActorRoutine(
  prisma: ActorDb,
  actor: RoutineActor,
  id: string,
  options: { activeBotOnly?: boolean; select?: Prisma.RoutineSelect } = {},
): Promise<RoutineRow | null> {
  if (stores.routines) {
    const record = await stores.routines.get(actor.spaceId, id);
    if (!record) return null;
    const [visible] = await routinesVisibleTo(
      prisma,
      actor,
      [record],
      options.activeBotOnly ?? false,
    );
    return visible ? asRow(visible) : null;
  }
  // Callers that name columns get them; the store path always returns the whole record.
  return findActorRoutineRow(prisma, actor, id, options) as Promise<RoutineRow | null>;
}

/** The routines of these bots that the actor may see. */
export async function listActorRoutines(
  prisma: ActorDb,
  actor: RoutineActor,
  botIds: string[],
): Promise<RoutineRow[]> {
  const routines = stores.routines;
  if (!routines) return listActorRoutineRows(prisma, actor, botIds);
  const lists = await Promise.all(
    botIds.map((botId) => routines.list({ spaceId: actor.spaceId, botId })),
  );
  return (await routinesVisibleTo(prisma, actor, lists.flat(), false)).map(asRow);
}

/** Creates a routine from the columns of a `routines` insert; Prisma's "SQL NULL" marker means none. */
export async function createRoutineRow(
  prisma: Pick<PrismaClient, "routine">,
  data: Prisma.RoutineUncheckedCreateInput,
): Promise<RoutineRow> {
  if (!stores.routines) return createRoutineData(prisma, data);
  const { historyControls, watch, watchState, crons, eventFilters, ...rest } = data;
  const plain = (value: unknown) =>
    value === undefined || value === Prisma.DbNull || value === Prisma.JsonNull ? null : value;
  const record = await stores.routines.create({
    ...(rest as Omit<RoutineRecord, "id" | "createdAt" | "updatedAt">),
    crons: Array.isArray(crons) ? crons : (crons?.set ?? []),
    eventFilters: eventFilters ?? {},
    historyControls: plain(historyControls),
    watch: plain(watch),
    watchState: plain(watchState),
  });
  return asRow(record);
}

/** Deletes a routine of the Space; false when the store finds none (Prisma throws, as before). */
export async function deleteRoutineRow(
  prisma: Pick<PrismaClient, "routine">,
  spaceId: string,
  id: string,
): Promise<boolean> {
  if (stores.routines) return (await stores.routines.remove(spaceId, id)) !== undefined;
  await deleteRoutineById(prisma, id);
  return true;
}

/** What a delivery needs of a routine it may start. */
export type InboundRoutine = Pick<
  RoutineRecord,
  | "id"
  | "name"
  | "prompt"
  | "modelProvider"
  | "modelId"
  | "thinkingLevel"
  | "eventFilters"
  | "memberUserId"
  | "threadMode"
>;

type InboundDb = Pick<PrismaClient, "routine" | "bot">;

/**
 * The routines a delivery (webhook, GitHub, email, chat message) may start, newest edit first:
 * active, set to this trigger, and the target person's own, or shared. With the RoutineStore the
 * rows come from it and the one fact it cannot see (a member's routine counts only in that
 * member's own private chat) is read from the bot; without, it is today's single query.
 */
export async function inboundRoutineCandidates(
  prisma: InboundDb,
  target: InboundTarget,
  trigger: InboundTrigger,
): Promise<InboundRoutine[]> {
  const routines = stores.routines;
  if (!routines) return findInboundRoutineRows(prisma, target, trigger);
  const rows = (await routines.list({ spaceId: target.spaceId, botId: target.botId })).filter(
    (row) => row.active && row.userId === target.userId && startsOn(row, trigger),
  );
  const ownChat = rows.some((row) => row.memberUserId !== null)
    ? await memberThreadOwned(prisma, target)
    : false;
  return rows
    .filter((row) => row.memberUserId === null || (row.memberUserId === target.userId && ownChat))
    .sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
    .map((row) => ({
      id: row.id,
      name: row.name,
      prompt: row.prompt,
      modelProvider: row.modelProvider,
      modelId: row.modelId,
      thinkingLevel: row.thinkingLevel,
      eventFilters: row.eventFilters,
      memberUserId: row.memberUserId,
      threadMode: row.threadMode,
    }));
}

/**
 * Whether the bot is private and this thread is the member's own chat with it: from the bot and
 * main-chat stores when both are set, else the one Prisma query.
 */
async function memberThreadOwned(
  prisma: Pick<PrismaClient, "bot">,
  target: InboundTarget,
): Promise<boolean> {
  const { bots, mainChats } = stores;
  if (!bots || !mainChats) return inboundMemberThreadOwned(prisma, target);
  const bot = await bots.get({ spaceId: target.spaceId, id: target.botId });
  if (bot?.conversationMode !== "private") return false;
  const own = await mainChats.find(target.spaceId, {
    memberBotId: target.botId,
    memberUserId: target.userId,
  });
  return own !== null && own === target.threadId;
}

function startsOn(row: RoutineRecord, trigger: InboundTrigger): boolean {
  switch (trigger.kind) {
    case "webhook":
      return row.webhookEnabled;
    case "github":
      return row.githubEnabled;
    case "message":
      return row.messageProvider === trigger.provider;
    case "email":
      return row.emailSenders !== null && trigger.senders.includes(row.emailSenders);
  }
}

/** One routine of the Space by id, whole, or null when it is gone (the RoutineStore when set). */
export async function routineById(
  prisma: Pick<PrismaClient, "routine">,
  routine: { spaceId: string; id: string },
): Promise<RoutineRow | null> {
  if (stores.routines) {
    const record = await stores.routines.get(routine.spaceId, routine.id);
    return record ? asRow(record) : null;
  }
  return findRoutineRow(prisma, routine.id);
}

const encodeDueCursor = (at: Date, id: string) =>
  Buffer.from(JSON.stringify([at.getTime(), id])).toString("base64url");

function decodeDueCursor(cursor: string): { at: Date; id: string } {
  const [ms, id] = JSON.parse(Buffer.from(cursor, "base64url").toString()) as [number, string];
  return { at: new Date(ms), id };
}

/**
 * One page of the routines due within `lookahead` of `now`, earliest first, outside paused
 * Spaces. The cursor is opaque: pass `nextCursor` back for the next page.
 */
export async function dueRoutinesPage(
  prisma: Reader,
  query: { now: Date; lookahead: number; limit: number; cursor?: string },
): Promise<{ items: Array<{ id: string; nextRunAt: Date | null }>; nextCursor?: string }> {
  if (stores.routines) {
    const page = await stores.routines.listDue({
      now: query.now,
      lookahead: query.lookahead,
      limit: query.limit,
      excludePausedSpaces: true,
      ...(query.cursor ? { cursor: query.cursor } : {}),
    });
    return {
      items: page.items.map((routine) => ({ id: routine.id, nextRunAt: routine.nextRunAt })),
      ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
    };
  }
  const rows = await listDueRoutineRows(prisma, {
    until: new Date(query.now.getTime() + query.lookahead),
    limit: query.limit,
    ...(query.cursor ? { after: decodeDueCursor(query.cursor) } : {}),
  });
  const last = rows.at(-1);
  return {
    items: rows,
    ...(rows.length === query.limit && last?.nextRunAt
      ? { nextCursor: encodeDueCursor(last.nextRunAt, last.id) }
      : {}),
  };
}

/** The store that routine edits write through, or undefined while `DAL_ROUTINES_APPROVALS` is off. */
export function routineEditStore(): RoutineStore | undefined {
  return stores.routines;
}

/** A store record as the row shape the routines API works with. */
export function routineRowOf(record: RoutineRecord): RoutineRow {
  return asRow(record);
}

/** The store that approval-rule edits write through, or undefined while the flag is off. */
export function approvalRuleEditStore(): ApprovalRuleStore | undefined {
  return stores.approvalRules;
}
