# D6: the DynamoDB worker (routines, wakeups, reconciler)

The `-worker` Lambda was a placeholder. With `ZIPLINE_WORKER=dynamodb` (and `ZIPLINE_CHAT_STORE=dynamodb`)
it runs `apps/worker/src/lambda/dynamo-worker.ts` on the DynamoDB table, with no Postgres. Default is
`placeholder`: nothing changes. No secret values appear here; the function reads the same Secrets Manager
secret as the API (`ZIPLINE_ENV_SECRET_ARN`).

## What it does

- **Reconcile pass** (one per batch of messages on `<stage>-reconcile`, which the schedule tick and the
  `run.finished`, `run.lease-expired` and `job.enqueued` topics feed):
  1. Runs nobody works on go back to the executor of their size tier: queued runs whose wake time passed
     and that are older than `graceMs` (60 s), and leased or running runs whose lease lapsed.
  2. Due routines start (`RoutineStore.listDue`, paused Spaces left out).
- **Routine firing:** the prompt is sent to the routine's thread (`main`; `new` and `keyed` open a
  sub-thread via `SubThreadStore.openForWork`) with trigger `routine`, so the run counts on the routine's
  busy counters (D6). The message nonce is `routine:<id>:<scheduledAt>`: a replay finds the same message
  and run. The routine then moves on with `advance` (one winner); a one-time routine turns itself off.
  A bot of an archived or missing record pauses its routines (`resumeOnRestore`).
- **Jobs and timers:** `run.continue {spaceId, runId}` hands the run to its executor;
  `routine.wakeup {spaceId, routineId, scheduledFor}` fires only while that occurrence is still due.
  Both arrive either as a bus envelope or as the envelope a fired wake timer sends. Anything else (and
  the fanout queue) is logged and dropped, not redelivered.

## Keys

The run lease store now keeps its `gsi1` entry through the whole life of a run: `SYS#RunDue` / wakeAt
while queued, `SYS#RunLeased` / leaseExpiresAt while leased or running (moved by heartbeat), none once
finished or cancelled. `createDynamoRunSweeper` queries those two partitions; nothing scans.
Runs already leased when this deploys have no entry until their next claim or heartbeat.

## Infrastructure (CDK)

`ZIPLINE_WORKER=dynamodb`: bundle `dist/worker` (`scripts/build-worker-lambda.mjs`), env secret read
grant, `DB_BACKEND=dynamodb`, `DYNAMODB_TABLE`, a `-reconcile` queue with DLQ subscribed to the tick and
trigger topics, and `WAKE_SCHEDULER=aws` with the wakeups queue as the timer target (the scheduler role
may send to it). No `DATABASE_URL`.

## Not covered

- Nothing yet creates routines or wake timers on DynamoDB (no routine API or tools on this path); the
  reconcile pass finds routines written to the table. Change-watch routines are left alone.
- A routine whose bot is still working is retried next pass (no steering).
- Background jobs other than the two above, notifications, retries of failed routine runs, failure
  backoff pauses, and the Prisma-era sweeps.
- Nothing has run on AWS; tests run against DynamoDB Local in CI.
