import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRunLeaseStore } from "./run-lease-store.dynamodb.js";
import { createDynamoRunSweeper } from "./run-sweeper.dynamodb.js";

const id = (label: string) => `${label}${randomUUID().replaceAll("-", "")}`;

describe.skipIf(!dynamoTestEndpoint)("DynamoDB run sweeper", () => {
  async function setup() {
    const handle = await createTestHandle();
    const spaceId = id("space");
    const leases = createDynamoRunLeaseStore(handle);
    const run = async (wakeAt?: Date) => {
      const ref = { spaceId, runId: id("run") };
      await leases.create({
        ...ref,
        botId: "bot",
        threadId: "thread",
        taskId: "task",
        userId: "user",
        trigger: "user",
        ...(wakeAt ? { wakeAt } : {}),
      });
      return ref;
    };
    const overdue = async (now = new Date()) => {
      const found = await createDynamoRunSweeper(handle).listOverdue({
        now,
        graceMs: 0,
        limit: 1000,
      });
      const mine = (refs: { spaceId: string; runId: string }[]) =>
        refs.filter((ref) => ref.spaceId === spaceId).map((ref) => ref.runId);
      return { due: mine(found.due), expired: mine(found.expired) };
    };
    return { leases, run, overdue };
  }

  it("lists queued runs that are due and not those still waiting", async () => {
    const t = await setup();
    const now = new Date();
    const ready = await t.run();
    const past = await t.run(new Date(now.getTime() - 1000));
    await t.run(new Date(now.getTime() + 3_600_000));
    expect((await t.overdue(now)).due.sort()).toEqual([ready.runId, past.runId].sort());
  });

  it("lists a run only while its lease has lapsed", async () => {
    const t = await setup();
    const now = new Date();
    const ref = await t.run();
    const claim = await t.leases.claim(ref, { workerId: "w", now, leaseMs: 60_000 });
    let found = await t.overdue(now);
    expect(found.due).toEqual([]);
    expect(found.expired).toEqual([]);
    // After the lease end it is expired, and a renewal moves it out again.
    found = await t.overdue(new Date(now.getTime() + 120_000));
    expect(found.expired).toEqual([ref.runId]);
    await t.leases.heartbeat(ref, {
      workerId: "w",
      fence: claim?.fence as number,
      now,
      leaseMs: 300_000,
    });
    expect((await t.overdue(new Date(now.getTime() + 120_000))).expired).toEqual([]);
  });

  it("forgets a run that finished, was cancelled or was requeued", async () => {
    const t = await setup();
    const now = new Date();
    const finished = await t.run();
    const claim = await t.leases.claim(finished, { workerId: "w", now, leaseMs: 1000 });
    await t.leases.release(
      finished,
      { workerId: "w", fence: claim?.fence as number },
      { status: "completed" },
    );
    const cancelled = await t.run();
    await t.leases.cancel(cancelled);
    const later = new Date(now.getTime() + 60_000);
    const found = await t.overdue(later);
    expect(found.expired).toEqual([]);
    expect(found.due).toEqual([]);
    // Requeued with a wake time in the future: waiting, not overdue.
    const requeued = await t.run();
    const second = await t.leases.claim(requeued, { workerId: "w", now, leaseMs: 1000 });
    await t.leases.release(
      requeued,
      { workerId: "w", fence: second?.fence as number },
      { status: "queued", wakeAt: new Date(later.getTime() + 3_600_000) },
    );
    expect((await t.overdue(later)).due).toEqual([]);
  });
});
