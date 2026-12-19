import { childSortKey, tenantKey } from "../dynamodb/keys.js";

/**
 * What a routine's own item says about its runs, so deleting the routine can be one conditional
 * write instead of a check against another entity (D6, #25).
 *
 * - `busyRuns`: runs of the routine that are queued, leased or running. The run lease store adds
 *   one when it creates a run with a `routineId` (in the same transaction as the run item) and
 *   takes one off after the run finishes or is cancelled, so a crash between the two leaves the
 *   count too high, which blocks a delete (safe) and never allows one that should not happen.
 * - `runTouchedAt` (epoch ms): when a run of the routine was last created or finished.
 *
 * Both are bumped with the item's version `v`, so a routine write that read the item earlier
 * fails its version condition and re-reads instead of overwriting a counter.
 */
export const BUSY_RUNS = "busyRuns";
export const RUN_TOUCHED_AT = "runTouchedAt";

/** The run statuses the lease protocol holds a routine busy for. */
export const BUSY_RUN_STATUSES: readonly string[] = ["queued", "leased", "running"];

export const routinePartition = (spaceId: string) => tenantKey(spaceId, "Routines", "all");
export const routineSortKey = (routineId: string) => childSortKey("Routine", routineId);
export const routineItemKey = (spaceId: string, routineId: string) => ({
  pk: routinePartition(spaceId),
  sk: routineSortKey(routineId),
});

/** The counters of a stored routine item, to carry over when the item is rewritten. */
export function runActivityOf(item: Record<string, unknown>): Record<string, unknown> {
  return {
    ...(typeof item[BUSY_RUNS] === "number" ? { [BUSY_RUNS]: item[BUSY_RUNS] } : {}),
    ...(typeof item[RUN_TOUCHED_AT] === "number" ? { [RUN_TOUCHED_AT]: item[RUN_TOUCHED_AT] } : {}),
  };
}

/** The `UpdateItem` fields that move the counters of a routine that still exists. */
export function routineRunActivityUpdate(
  spaceId: string,
  routineId: string,
  change: { busy: 1 | 0 | -1; now: number },
) {
  return {
    Key: routineItemKey(spaceId, routineId),
    UpdateExpression: "ADD #busy :busy, #v :one SET #touched = :now",
    ConditionExpression:
      change.busy < 0 ? "attribute_exists(pk) AND #busy > :zero" : "attribute_exists(pk)",
    ExpressionAttributeNames: { "#busy": BUSY_RUNS, "#touched": RUN_TOUCHED_AT, "#v": "v" },
    ExpressionAttributeValues: {
      ":busy": change.busy,
      ":one": 1,
      ":now": change.now,
      ...(change.busy < 0 ? { ":zero": 0 } : {}),
    },
  };
}

/** Whether a stored routine item has a run the guard counts as activity. */
export function hasRunActivity(
  item: Record<string, unknown>,
  guard: { statuses: readonly string[]; updatedAfter?: Date },
): boolean {
  const holdsBusy = guard.statuses.some((status) => BUSY_RUN_STATUSES.includes(status));
  if (holdsBusy && Number(item[BUSY_RUNS] ?? 0) > 0) return true;
  const touched = item[RUN_TOUCHED_AT];
  return (
    guard.updatedAfter !== undefined &&
    typeof touched === "number" &&
    touched > guard.updatedAfter.getTime()
  );
}
