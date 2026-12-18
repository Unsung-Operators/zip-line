# Scheduled wakeups and reconciliation (serverless)

Part of the AWS serverless epic (B2). Everything here is off by default.

- `WAKE_SCHEDULER=aws`: a keyed `run.continue` or `routine.wakeup` job due in the future becomes one
  one-shot EventBridge Scheduler entry (`at(...)`, deletes itself after firing). Cancelling the job
  deletes the entry; a missing entry is not an error. The fired entry carries `{key, dueAt, payload}`;
  the handler enqueues the payload to run now. `memory` does the same in-process for tests.
- `RECONCILER_MODE=scheduled`: the worker starts no interval timer. A pass runs for each message on
  `reconciler.tick` (a recurring EventBridge schedule, interval chosen in infra, 1-5 min proposed),
  `run.finished`, `run.lease-expired` and `job.enqueued`. Passes do not need leader election: steps use
  keyed jobs and conditional updates, and overlapping calls in one process share one pass.
- Latency: every fired timer logs `wake.lag_ms` (handler start minus `dueAt`) with running p50/p95/max.
  EventBridge Scheduler has one-second resolution, so expect about 1 s plus invocation time; record
  measured numbers here once the stack is deployed.

Not covered yet: transactional enqueues (`enqueueIn`) stay on the database queue; infra for the
schedule group, role and tick schedule; publishers for the three trigger topics.
