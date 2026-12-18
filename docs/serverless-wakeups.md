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

Trigger publishers (`RECONCILER_MODE=scheduled` only; in `interval` mode nothing is wrapped):

- `reconciler.tick`: published by an EventBridge Scheduler `rate()` schedule in the CDK stack
  (`ZIPLINE_RECONCILER_TICK_MINUTES`, 1-5, default 5). It is the backstop for every lost signal.
- `job.enqueued`: the worker's and API's job publisher signals it after each stored enqueue, at most
  once per 2 s per process, so a pass that enqueues jobs does not trigger itself in a loop.
- `run.finished`: published when a run attempt ends (`finishRunAttempt`) for any outcome.
- `run.lease-expired`: claiming or renewing a run lease arms a one-shot timer (needs
  `WAKE_SCHEDULER`) one second past the expiry; a renewal moves it, ending the attempt deletes it.
  Without a wake scheduler the tick finds expired leases instead. The fired timer's target must
  route payloads with `trigger: "run.lease-expired"` to `triggerFromWake` (stack work, item 5).
- A failed publish is logged and never fails the run or the enqueue.
- Bus names: SNS and SQS reject dots, so the AWS bus driver maps `reconciler.tick` to
  `<prefix>reconciler-tick` (also queues). CDK creates the five trigger topics and `sweep.hourly`'s
  hourly EventBridge rule with the same names.
- `WAKEUP_DRIVER=memory` in the API follows `RECONCILER_MODE` too. With `scheduled` it runs a pass per
  in-process trigger; nothing publishes `reconciler.tick` there, so it is for tests.

Not covered yet: transactional enqueues (`enqueueIn`) stay on the database queue; the Lambda that
receives fired timers; subscribing worker queues in the stack.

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
