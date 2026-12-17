import { getLogger } from "@rakazo/logging";
import type { DynamoHandle } from "../dynamodb/client.js";
import { childSortKey, systemKey } from "../dynamodb/keys.js";
import type {
  ComputerRunEnd,
  ComputerRunRecord,
  ComputerRunStore,
  ComputerRunSubject,
} from "./computer-run-store.js";

/**
 * Key design. One item per run, in the computer's partition:
 *
 * - `pk = SYS#ComputerRun#<computerId>`, `sk = Run#<startedAt epoch ms, 15 digits>`. Not tenant
 *   keyed: a run outlives its computer, space and user (Postgres sets `spaceId`/`userId` null),
 *   so `spaceId`/`userId` are plain attributes. (computerId, startedAt) uniqueness is the key
 *   itself, so recording a start twice is a conditional put that loses. One Query on `pk` is
 *   "a computer's runs, oldest first".
 * - Attributes: `entity`, `v`, `computerId`, `spaceId?`, `userId?`, `kind`, `size?`,
 *   `providerRef?`, `ownConnection`, `startedAt`, `endedAt?`, `endReason?`, `lastSeenAt?` (epoch ms).
 * - Open runs (access pattern "runs not ended", Postgres `computer_runs_open_idx`) carry
 *   `gsi1pk = SYS#ComputerRunOpen`, `gsi1sk = <computerId>#<startedAt, 15 digits>`; ending a run
 *   removes both, so the index holds only open runs. The reconciler reads it instead of scanning.
 * - Every end is a conditional UpdateItem guarded by `attribute_not_exists(endedAt)`, so a late
 *   end never overwrites an earlier one and a restart's newer run is untouched.
 * - Reconcile cannot join `computers` the way the SQL does, so it reads computer state through
 *   `ComputerStateSource` (a `ComputerStore`-backed implementation arrives with the computer
 *   state part of D5).
 * - Billing's "run time per space and user and period" aggregate is not served here: it needs its
 *   own projection (`T#<space>` partition) with the billing area (D8).
 */
const PAD = 15;
const OPEN_INDEX = "SYS#ComputerRunOpen";
const LIVE_STATES = ["running", "booting", "suspending"];

/** What reconcile needs to know about computers, which Postgres reads with a join. */
export type ComputerRunStateSource = {
  /** The computer's lifecycle state, or undefined when its row is gone. */
  get(computerId: string): Promise<{ state: string; runningSince: Date | null } | undefined>;
  /** Computers in `running` or `suspending` with a `runningSince`, other than `desktop` kind. */
  listRunning(): Promise<
    Array<ComputerRunSubject & { runningSince: Date; runningSizeSince?: Date | null }>
  >;
};

type Item = Record<string, unknown>;

const pad = (ms: number) => String(ms).padStart(PAD, "0");
const date = (value: unknown) => (value === undefined ? null : new Date(Number(value)));

function toRecord(item: Item): ComputerRunRecord {
  return {
    computerId: item.computerId as string,
    spaceId: (item.spaceId as string | undefined) ?? null,
    userId: (item.userId as string | undefined) ?? null,
    kind: item.kind as string,
    size: (item.size as string | undefined) ?? null,
    providerRef: (item.providerRef as string | undefined) ?? null,
    ownConnection: item.ownConnection === true,
    startedAt: new Date(Number(item.startedAt)),
    endedAt: date(item.endedAt),
    endReason: (item.endReason as string | undefined) ?? null,
    lastSeenAt: date(item.lastSeenAt),
  };
}

export function createDynamoComputerRunStore(
  handle: DynamoHandle,
  computers: ComputerRunStateSource,
): ComputerRunStore {
  const keyOf = (computerId: string, startedAtMs: number) => ({
    pk: systemKey("ComputerRun", computerId),
    sk: childSortKey("Run", pad(startedAtMs)),
  });

  const isConditionFailure = (error: unknown) =>
    (error as { name?: string }).name === "ConditionalCheckFailedException";

  /** Recording never fails the transition that calls it. */
  async function guarded(
    computerId: string,
    transition: string,
    work: () => Promise<void>,
    extra: Record<string, string> = {},
  ) {
    try {
      await work();
    } catch (error) {
      getLogger().error("computer.run_record_failed", error, {
        "computer.id": computerId,
        transition,
        ...extra,
      });
    }
  }

  async function openRuns(computerId: string): Promise<Item[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const items: Item[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :run)",
          FilterExpression: "attribute_not_exists(endedAt)",
          ExpressionAttributeValues: {
            ":pk": systemKey("ComputerRun", computerId),
            ":run": "Run#",
          },
          ExclusiveStartKey: startKey,
        }),
      );
      items.push(...((page.Items ?? []) as Item[]));
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return items;
  }

  /** Ends one run unless it already ended. `endedAtSeen` places the end at `lastSeenAt` when set. */
  async function endRun(
    computerId: string,
    startedAtMs: number,
    endedAt: Date,
    reason: ComputerRunEnd,
    endedAtSeen: boolean,
  ) {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: keyOf(computerId, startedAtMs),
          UpdateExpression: `SET endedAt = ${endedAtSeen ? "if_not_exists(lastSeenAt, :at)" : ":at"}, endReason = :reason ADD v :one REMOVE gsi1pk, gsi1sk`,
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(endedAt)",
          ExpressionAttributeValues: { ":at": endedAt.getTime(), ":reason": reason, ":one": 1 },
        }),
      );
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
    }
  }

  async function openRun(computer: ComputerRunSubject, startedAt: Date, lastSeenAt?: Date) {
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    const ms = startedAt.getTime();
    try {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          ConditionExpression: "attribute_not_exists(pk)",
          Item: {
            ...keyOf(computer.id, ms),
            entity: "ComputerRun",
            v: 1,
            computerId: computer.id,
            spaceId: computer.spaceId,
            userId: computer.userId,
            kind: computer.kind,
            providerRef: computer.providerRef,
            ownConnection: computer.ownConnection ?? false,
            ...(computer.runningSizeSince?.getTime() === ms && computer.runningSize
              ? { size: computer.runningSize }
              : {}),
            startedAt: ms,
            ...(lastSeenAt ? { lastSeenAt: lastSeenAt.getTime() } : {}),
            gsi1pk: OPEN_INDEX,
            gsi1sk: `${computer.id}#${pad(ms)}`,
          },
        }),
      );
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
    }
  }

  async function seen(computerId: string, runningSince: Date) {
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    try {
      await handle.doc.send(
        new UpdateCommand({
          TableName: handle.table,
          Key: keyOf(computerId, runningSince.getTime()),
          UpdateExpression: "SET lastSeenAt = :now ADD v :one",
          ConditionExpression: "attribute_exists(pk) AND attribute_not_exists(endedAt)",
          ExpressionAttributeValues: { ":now": Date.now(), ":one": 1 },
        }),
      );
    } catch (error) {
      if (!isConditionFailure(error)) throw error;
    }
  }

  async function list(computerId: string): Promise<ComputerRunRecord[]> {
    const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
    const records: ComputerRunRecord[] = [];
    let startKey: Record<string, unknown> | undefined;
    do {
      const page = await handle.doc.send(
        new QueryCommand({
          TableName: handle.table,
          ConsistentRead: true,
          KeyConditionExpression: "pk = :pk AND begins_with(sk, :run)",
          ExpressionAttributeValues: {
            ":pk": systemKey("ComputerRun", computerId),
            ":run": "Run#",
          },
          ExclusiveStartKey: startKey,
        }),
      );
      records.push(...((page.Items ?? []) as Item[]).map(toRecord));
      startKey = page.LastEvaluatedKey;
    } while (startKey);
    return records;
  }

  async function recordSeen(computer: { id: string; runningSince?: Date | null }) {
    const runningSince = computer.runningSince;
    if (!runningSince) return;
    await guarded(computer.id, "seen", () => seen(computer.id, runningSince));
  }

  return {
    async recordStart(computer, startedAt, previousEnd = "reconciled") {
      // Host computers run on the user's own machine, and Electron, not Rakazo, sees them stop.
      if (computer.kind === "desktop") return;
      await guarded(computer.id, "start", async () => {
        for (const run of await openRuns(computer.id)) {
          const runStart = Number(run.startedAt);
          if (runStart < startedAt.getTime()) {
            await endRun(computer.id, runStart, startedAt, previousEnd, true);
          }
        }
        await openRun(computer, startedAt);
      });
      await recordSeen({ id: computer.id, runningSince: startedAt });
    },
    recordSeen,
    async recordEnd(computer, reason) {
      const now = new Date();
      await guarded(
        computer.id,
        "end",
        async () => {
          const placeAtLastSeen = reason === "gone";
          if (computer.runningSince) {
            await endRun(
              computer.id,
              computer.runningSince.getTime(),
              now,
              reason,
              placeAtLastSeen,
            );
            return;
          }
          for (const run of await openRuns(computer.id)) {
            if (Number(run.startedAt) <= now.getTime()) {
              await endRun(computer.id, Number(run.startedAt), now, reason, placeAtLastSeen);
            }
          }
        },
        { reason },
      );
    },
    async reconcile(now = new Date()) {
      const { QueryCommand } = await import("@aws-sdk/lib-dynamodb");
      let startKey: Record<string, unknown> | undefined;
      do {
        const page = await handle.doc.send(
          new QueryCommand({
            TableName: handle.table,
            IndexName: "gsi1",
            KeyConditionExpression: "gsi1pk = :open",
            ExpressionAttributeValues: { ":open": OPEN_INDEX },
            ExclusiveStartKey: startKey,
          }),
        );
        for (const run of (page.Items ?? []) as Item[]) {
          const computerId = run.computerId as string;
          const startedAtMs = Number(run.startedAt);
          const computer = await computers.get(computerId);
          const stale =
            !computer ||
            !LIVE_STATES.includes(computer.state) ||
            computer.runningSince?.getTime() !== startedAtMs;
          if (!stale) continue;
          // A run whose computer row is gone ends now; otherwise where it was last seen.
          const lastSeen = run.lastSeenAt === undefined ? now.getTime() : Number(run.lastSeenAt);
          const endedAt = computer ? new Date(Math.max(lastSeen, startedAtMs)) : now;
          await endRun(
            computerId,
            startedAtMs,
            endedAt,
            computer ? "reconciled" : "deleted",
            false,
          );
        }
        startKey = page.LastEvaluatedKey;
      } while (startKey);
      // A booting computer may still carry the start of its previous stretch, so only computers
      // that finished starting are listed.
      for (const computer of await computers.listRunning()) {
        if (computer.kind === "desktop") continue;
        await openRun(computer, computer.runningSince, computer.runningSince);
      }
    },
    list,
    async ownConnectionOf(computerId, providerRef) {
      const runs = await list(computerId);
      return runs.findLast((run) => run.providerRef === providerRef)?.ownConnection;
    },
  };
}
