# Routines and scheduled work (serverless)

Part of the AWS serverless epic (B4, #8). Needs `WAKE_SCHEDULER=aws` (B2, `docs/serverless-wakeups.md`)
and a job path to run the fired job (B1, `WAKEUP_DRIVER=bus`). Defaults are unchanged.

## Design (decision of 2026-12-15)

One one-shot EventBridge Scheduler entry per routine, holding its next run, re-armed after each
run. There is no per-minute checker, so the database is not woken every minute.

| Routine change                                                       | Timer                                                                                                               |
| -------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Create, resume, edit (cron, interval, one-shot, end date, time zone) | `routine.wakeup` is enqueued for `nextRunAt` under key `routine:<id>`; the timer is created, or moved if one exists |
| Pause, archive, delete, run ended                                    | the key is cancelled; a missing timer is not an error                                                               |
| Timer fires                                                          | the carried job is enqueued to run now (B1 dispatch)                                                                |
| Run starts                                                           | `wakeRoutine` claims the occurrence and writes the next `nextRunAt`, then arms the next timer                       |

The database stays the source of truth. The timer carries only `{routineId, scheduledFor}`.

## Idempotency per occurrence

`wakeRoutine` runs only when the routine is active and `nextRunAt` equals the carried
`scheduledFor`, and the claim is a conditional update on that value. A duplicate delivery, a timer
left behind by a deleted or edited routine, or a timer for an old time finds a different
`nextRunAt` and does nothing. Timers early by a second are re-armed (`deferFutureRoutine`).

## Time zones and DST

Timers are always `at(...)` in UTC. The routine's own time zone is applied when the next
occurrence is computed (`nextRoutineRunDateAcross`), after each run, so 9:00 local stays 9:00 local
across daylight-saving changes. Tests: `packages/adapters/src/routines/routine-timers.test.ts`.
EventBridge's schedule time-zone field is not needed with one-shot entries.

## Drift

A timer lost after the database committed (a failed API call, a deleted schedule) is repaired by
the reconciler pass: it re-enqueues every active routine whose `nextRunAt` is due or within a
minute (`ROUTINE_LOOKAHEAD_MS`), which re-creates the timer. A lost timer therefore fires late by
up to one reconciler tick (`reconciler.tick`), not never. A leftover timer is harmless (see above).

## Watch routines

A watch (files, command, HTTP, restock, MCP) polls on an interval. In this design each check is
the routine's next one-shot timer, re-armed after each check, so it is a scheduled invocation
rather than a poller. Cost: every check wakes the worker and the database once, and the shortest
interval is the watch's `everyMinutes` plus about one second of scheduler resolution. Listed for D4
(#23): watches that read local files or run commands need a computer, not a Lambda.

## Not covered

- Far-future drift: a timer lost more than a minute before it is due is not found until it is due
  (no wider re-arm scan, and no listing of schedules in the group to find orphans).
- CDK for the schedule group, role and target (B2 gap), and a deployed latency measurement.
- Real EventBridge and Postgres were not exercised; tests use fakes.
