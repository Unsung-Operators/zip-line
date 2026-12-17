import {
  createCalendarEntry,
  deleteCalendarEntry,
  listCalendarRange,
  updateCalendarEntry,
} from "../content/calendar.js";
import { requireSpaceMember, spaceMemberships } from "../spaces/space-membership.js";
import type { RouterContext } from "./context.js";

export function calendarRoutes(ctx: RouterContext) {
  const { deps, calendarEnabled } = ctx;
  const requireMember = (actor: { spaceId: string; userId: string }) =>
    requireSpaceMember(spaceMemberships(deps), actor);
  return {
    calendar: {
      range: calendarEnabled.calendar.range.handler(async ({ context, input }) => {
        await requireMember(context.actor);
        return listCalendarRange(deps.prisma, context.actor, input);
      }),
      createEntry: calendarEnabled.calendar.createEntry.handler(async ({ context, input }) => {
        await requireMember(context.actor);
        return createCalendarEntry(deps.prisma, context.actor, input, deps.events);
      }),
      updateEntry: calendarEnabled.calendar.updateEntry.handler(async ({ context, input }) => {
        await requireMember(context.actor);
        return updateCalendarEntry(deps.prisma, context.actor, input, deps.events);
      }),
      deleteEntry: calendarEnabled.calendar.deleteEntry.handler(async ({ context, input }) => {
        await requireMember(context.actor);
        return deleteCalendarEntry(deps.prisma, context.actor, input.recordId, deps.events);
      }),
    },
  };
}
