import type { DynamoHandle } from "../dynamodb/client.js";
import { RUN_DUE_INDEX, RUN_LEASED_INDEX, runIndexTime } from "./run-lease-store.dynamodb.js";
import type { RunRef } from "./run-lease-store.js";

/**
 * Finds the runs nobody is working on (D1, epic #1), for the reconciler of a DynamoDB-only
 * deployment. It reads the sparse `gsi1` entries the run lease store keeps, so it never scans:
 *
 * - `due`: queued runs whose wake time has passed, and that have waited `graceMs` since they were
 *   created (a run just handed to its executor is not lost yet). Their hand-off was dropped or
 *   they were requeued with a wake time.
 * - `expired`: leased or running runs whose lease ran out, because the function holding them died.
 *
 * The caller hands each run to an executor again; the executor's claim is the only authority on
 * whether it still may run, so a run listed twice or already taken costs one skipped message.
 */
export interface RunSweeper {
  listOverdue(input: {
    now: Date;
    graceMs?: number;
    limit: number;
  }): Promise<{ due: RunRef[]; expired: RunRef[] }>;
}

const DEFAULT_GRACE_MS = 60_000;

/** `T#<space>#Run#<id>` to its parts; undefined for any other key. */
function runRefOf(pk: unknown): RunRef | undefined {
  if (typeof pk !== "string") return undefined;
  const [tenant, spaceId, entity, runId, ...rest] = pk.split("#");
  if (tenant !== "T" || entity !== "Run" || !spaceId || !runId || rest.length > 0) return undefined;
  return { spaceId, runId };
}

export function createDynamoRunSweeper(handle: DynamoHandle): RunSweeper {
  async function query(
    partition: string,
    until: number,
    limit: number,
    filter?: { expression: string; values: Record<string, unknown> },
  ): Promise<RunRef[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const found: RunRef[] = [];
    let start: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          IndexName: "gsi1",
          KeyConditionExpression: "gsi1pk = :pk AND gsi1sk <= :until",
          ...(filter ? { FilterExpression: filter.expression } : {}),
          ExpressionAttributeValues: {
            ":pk": partition,
            ":until": runIndexTime(until),
            ...(filter?.values ?? {}),
          },
          ...(start ? { ExclusiveStartKey: start } : {}),
        }),
      );
      for (const item of page.Items ?? []) {
        const ref = runRefOf(item.pk);
        if (ref && found.length < limit) found.push(ref);
      }
      start = page.LastEvaluatedKey;
    } while (start && found.length < limit);
    return found;
  }

  return {
    async listOverdue({ now, graceMs = DEFAULT_GRACE_MS, limit }) {
      const at = now.getTime();
      const [due, expired] = await Promise.all([
        // A queued run with no wake time sorts first, so age decides: only a run created before
        // the grace period counts. One written by the lease store alone (no creation time) does too.
        query(RUN_DUE_INDEX, at, limit, {
          expression:
            "attribute_exists(wakeAt) OR attribute_not_exists(createdAt) OR createdAt <= :cutoff",
          values: { ":cutoff": at - graceMs },
        }),
        query(RUN_LEASED_INDEX, at, limit),
      ]);
      return { due, expired };
    },
  };
}
