import type { CalendarSource } from "@rakazo/adapter-kit";
import type {
  Actor,
  CalendarEntry,
  CalendarRangeInput,
  CreateCalendarEntryInput,
  UpdateCalendarEntryInput,
} from "@rakazo/contracts";
import type { PrismaClient, ThreadEvents } from "@rakazo/db";
import {
  createWorkspaceCalendarEntry,
  deleteWorkspaceCalendarEntry,
  listWorkspaceCalendarRange,
  updateWorkspaceCalendarEntry,
} from "@rakazo/db";

export async function listCalendarRange(
  prisma: PrismaClient,
  actor: Actor,
  input: CalendarRangeInput,
  extraSources: readonly CalendarSource[] = [],
): Promise<CalendarEntry[]> {
  return listWorkspaceCalendarRange(
    prisma,
    actor,
    {
      from: new Date(input.from),
      to: new Date(input.to),
      includeCancelled: input.includeCancelled,
    },
    extraSources,
  );
}

export async function createCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  input: CreateCalendarEntryInput,
  events?: ThreadEvents,
): Promise<CalendarEntry> {
  return createWorkspaceCalendarEntry(prisma, actor, input, { events });
}

export async function updateCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  input: UpdateCalendarEntryInput,
  events?: ThreadEvents,
): Promise<CalendarEntry> {
  return updateWorkspaceCalendarEntry(prisma, actor, input, events);
}

export async function deleteCalendarEntry(
  prisma: PrismaClient,
  actor: Actor,
  recordId: string,
  events?: ThreadEvents,
): Promise<{ ok: true }> {
  return deleteWorkspaceCalendarEntry(prisma, actor, recordId, events);
}
