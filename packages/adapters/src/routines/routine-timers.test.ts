import type { BackgroundJob, JobPublisher } from "@rakazo/adapter-kit";
import { routineJobKey, routineWakeupJob } from "@rakazo/adapter-kit";
import { nextRoutineRunDateAcross } from "@rakazo/core";
import { describe, expect, it, vi } from "vitest";
import {
  createTimerJobPublisher,
  jobFromWake,
} from "../runs/wakeups/scheduled/scheduled-job-publisher.js";
import { nextRoutineWatchAt } from "./routine-watch.js";

/** B4 (#8): a routine's next run is one keyed one-shot timer, re-armed after each run. */
function harness() {
  const timers = new Map<string, { at: Date; payload: unknown }>();
  const queued: BackgroundJob[] = [];
  const inner: JobPublisher = {
    enqueue: vi.fn(async (job: BackgroundJob) => {
      queued.push(job);
    }),
    enqueueIn: async () => undefined,
    enqueueManyIn: async () => undefined,
    cancelIn: async () => undefined,
    cancel: async () => undefined,
    close: async () => undefined,
  };
  const scheduler = {
    schedule: async (t: { key: string; at: Date; payload: unknown }) => {
      timers.set(t.key, { at: t.at, payload: t.payload });
    },
    cancel: async (key: string) => {
      timers.delete(key);
    },
  };
  const now = new Date("2026-03-01T00:00:00Z");
  return { timers, queued, inner, jobs: createTimerJobPublisher(inner, scheduler, () => now), now };
}

describe("routine timers", () => {
  it("holds one timer per routine and moves it when the routine changes", async () => {
    const { timers, jobs } = harness();
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-02T09:00:00Z")));
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-03T09:00:00Z")));
    expect([...timers.keys()]).toEqual([routineJobKey("r1")]);
    expect(timers.get(routineJobKey("r1"))?.at.toISOString()).toBe("2026-03-03T09:00:00.000Z");
  });

  it("deletes the timer when the routine is deleted or paused", async () => {
    const { timers, jobs } = harness();
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-02T09:00:00Z")));
    await jobs.cancel(routineJobKey("r1"));
    await jobs.cancel(routineJobKey("r1"));
    expect(timers.size).toBe(0);
  });

  it("delivers a fired timer to the dispatch path as a job due now", async () => {
    const { timers, queued, inner, jobs } = harness();
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-02T09:00:00Z")));
    const timer = timers.get(routineJobKey("r1"));
    await jobFromWake(inner)({ payload: timer?.payload });
    expect(queued).toHaveLength(1);
    expect(queued[0]).toMatchObject({
      name: "routine.wakeup",
      payload: { routineId: "r1", scheduledFor: "2026-03-02T09:00:00.000Z" },
      replaceKey: routineJobKey("r1"),
    });
    expect(queued[0]?.availableAt).toBeUndefined();
  });

  it("carries the occurrence, so a repeated delivery names the same one", async () => {
    const { timers, jobs } = harness();
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-02T09:00:00Z")));
    const first = JSON.stringify(timers.get(routineJobKey("r1"))?.payload);
    await jobs.enqueue(routineWakeupJob("r1", new Date("2026-03-02T09:00:00Z")));
    expect(JSON.stringify(timers.get(routineJobKey("r1"))?.payload)).toBe(first);
  });

  it("arms a watch routine's next check as a timer too", async () => {
    const { timers, jobs, now } = harness();
    await jobs.enqueue(routineWakeupJob("w1", nextRoutineWatchAt({ everyMinutes: 15 }, now)));
    expect(timers.get(routineJobKey("w1"))?.at.toISOString()).toBe("2026-03-01T00:15:00.000Z");
  });
});

describe("routine timers across time zones", () => {
  const daily9 = ["0 9 * * *"];
  const next = (after: string, tz: string, crons = daily9) =>
    nextRoutineRunDateAcross(crons, new Date(after), new Date(after), tz)?.toISOString();

  it("keeps 9:00 local across the spring-forward change", () => {
    // New York moves to daylight time on 2026-03-08.
    expect(next("2026-03-07T15:00:00Z", "America/New_York")).toBe("2026-03-08T13:00:00.000Z");
    expect(next("2026-03-08T13:00:00Z", "America/New_York")).toBe("2026-03-09T13:00:00.000Z");
  });

  it("keeps 9:00 local across the fall-back change", () => {
    // New York returns to standard time on 2026-11-01.
    expect(next("2026-10-31T13:00:00Z", "America/New_York")).toBe("2026-11-01T14:00:00.000Z");
  });

  it("does not skip or repeat a run that falls in the missing hour", () => {
    const runs = ["2026-03-07T12:00:00Z", "2026-03-08T12:00:00Z"].map((from) =>
      next(from, "America/New_York", ["30 2 * * *"]),
    );
    expect(runs[0]).toBeDefined();
    expect(runs[1]).toBeDefined();
    expect(runs[1]).not.toBe(runs[0]);
  });

  it("follows a zone with a half-hour offset and none at all", () => {
    expect(next("2026-06-01T00:00:00Z", "Asia/Kolkata")).toBe("2026-06-01T03:30:00.000Z");
    expect(next("2026-06-01T10:00:00Z", "Asia/Kolkata")).toBe("2026-06-02T03:30:00.000Z");
    expect(next("2026-06-01T10:00:00Z", "UTC")).toBe("2026-06-02T09:00:00.000Z");
  });
});
