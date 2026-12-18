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

See `docs/serverless-routines.md` for routines.

Not covered yet: transactional enqueues (`enqueueIn`) stay on the database queue; infra for the
schedule group, role and tick schedule; publishers for the three trigger topics.

## Event-driven job dispatch (B1)

`WAKEUP_DRIVER=bus` (default stays `graphile`; `memory` unchanged) publishes background jobs to the
bus topic `job.dispatch` and consumes them from the `job-dispatch` queue (SNS -> SQS, with a
dead-letter queue). No Graphile Worker, no queue listener, no run-handoff scan.

- Idempotency: delivery is at-least-once. A duplicate of one message in the same process is
  dropped; across processes the handlers' leases and conditional updates make a repeat a no-op.
- Retries: a handler that throws is redelivered by the queue (visibility timeout is the
  backoff) and moves to the DLQ after 5 receives. A job whose `maxAttempts` is lower stops at that.
  Handlers see the receive count as the attempt number.
- Ordering: a job's `queueName` is the FIFO message group (list the topic in `BUS_FIFO_TOPICS`).
- Cancel: `cancel` stops this process's delayed job and drops a delivery published before it.

Not covered: the queue-order reads and the transactional `enqueueIn` need job rows (D6, #25), so
`enqueueIn` publishes at once and `pendingUntil` reports an empty queue. A delayed job waits on an
in-process timer; use `WAKE_SCHEDULER=aws` for keyed wakeups. The Lambda event-source handler and
the idle-connections check need the stack (S3, E1).
