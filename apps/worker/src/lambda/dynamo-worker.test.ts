import { describe, expect, it } from "vitest";
import { workOf } from "./dynamo-worker.js";

const arn = (queue: string) => `arn:aws:sqs:us-east-1:123456789012:zipline-nonprod-${queue}`;
const record = (queue: string, body: unknown) => ({
  messageId: "m1",
  eventSourceARN: arn(queue),
  body: JSON.stringify(body),
});

describe("workOf", () => {
  it("answers every reconciliation trigger with a pass", () => {
    expect(workOf(record("reconcile", { id: "reconciler.tick", payload: {} }))).toEqual({
      kind: "reconcile",
    });
  });

  it("reads a job from the bus envelope and from a fired timer alike", () => {
    const job = { name: "run.continue", payload: { spaceId: "s1", runId: "r1" } };
    const expected = { kind: "run", spaceId: "s1", runId: "r1" };
    expect(workOf(record("jobs", { id: "x", idempotencyKey: "k", payload: job }))).toEqual(
      expected,
    );
    expect(
      workOf(record("wakeups", { key: "run:r1", dueAt: "2026-01-01T00:00:00.000Z", payload: job })),
    ).toEqual(expected);
  });

  it("reads a routine wakeup", () => {
    const payload = { spaceId: "s1", routineId: "rt1", scheduledFor: "2026-01-01T00:00:00.000Z" };
    expect(
      workOf(
        record("wakeups", {
          key: "routine:rt1",
          dueAt: "x",
          payload: { name: "routine.wakeup", payload },
        }),
      ),
    ).toEqual({ kind: "routine", ...payload });
  });

  it("drops what it cannot run instead of redelivering it", () => {
    expect(workOf(record("fanout", { payload: {} })).kind).toBe("ignore");
    expect(workOf(record("jobs", { payload: { name: "page.revise", payload: {} } })).kind).toBe(
      "ignore",
    );
    // A job from the Postgres-era queue names no space: it cannot be found on DynamoDB.
    expect(
      workOf(record("jobs", { payload: { name: "run.continue", payload: { runId: "r1" } } })).kind,
    ).toBe("ignore");
  });
});
