# S4: run continuation across Lambda invocations, and auto-upsize (#15)

A run that outlives one executor invocation continues in the next, and a run on the default tier
moves to a larger one when it first needs a work tool. Both only exist inside the executor function
(`RUN_EXECUTOR=lambda` plus `AWS_LAMBDA_FUNCTION_NAME`); in the API, the worker and Docker/EC2
nothing here is built, and runs behave as before.

## How a run continues

The worker already ends a turn between steps when its process is stopping (`yieldSignal`, the
`yielded` event, `handBackBetweenSteps`): every step so far goes into the turn checkpoint, the run is
queued, and another process resumes it with the next model call. S4 reuses that path and adds a second
reason to take it. Code: `packages/adapters/src/runs/lambda/run-continuation.ts` (`RunContinuations`).

1. The executor handler tells `RunContinuations` how long the invocation has left
   (`context.getRemainingTimeInMillis()`) before each queue message.
2. Each turn gets a yield signal that aborts at `RUN_CONTINUE_AT` (default 0.8) of the function timeout
   (`RUN_FUNCTION_TIMEOUT_MS`, default 15 minutes, which is what the CDK stack sets).
3. At the next step boundary after it aborts, the turn saves its checkpoint and the run goes back to
   `queued`. `LambdaRunStarter` publishes `run.continue` with the run's size, and the executor
   function waits for that publish (`settleRunDispatches`) before it returns.
4. The next invocation claims the run and resumes with the next model call.

### Never start a step that cannot finish

The signal is checked at step boundaries only, and a step is a model call plus its tool calls. Nothing
new starts after the deadline: the margin (20% by default, 3 minutes) is what one step may still use. A
step that takes longer than the margin is the limit of this design, and the function timeout then ends
it as it would any crash; the lease expires and the reconciler requeues the run from its last
checkpoint. Lower `RUN_CONTINUE_AT` for deployments whose steps are long.
Each invocation runs at least one step, so a very low timeout still makes progress.

### Duplicate deliveries

SQS delivers at least once. A duplicate of a continuation cannot run a step twice: the run is claimed
under a lease fence (`claimRunAttempt`), so a second delivery while the first runs finds the lease held
and does nothing; one that arrives after the run moved on finds the run done, or resumes from the
newest checkpoint, which already holds every finished step. A step in flight when a function dies is
the usual crash case: the lease expires and the step is repeated, as on a worker.

## Auto-upsize

On by default with the executor (`RUN_AUTO_UPSIZE=false` turns it off). The first call of a work tool
(`RUN_UPSIZE_TOOLS`, default `shell,write_file`) by a run on the deployment default tier is not run.
The model is given a result saying the run is moving to a larger machine and to call the tool again,
the turn yields at that step boundary, `runs.runSize` becomes the work tier (`LAMBDA_RUN_SIZE_WORK`,
default `2gb`; if that tier is not offered, the smallest offered tier above the default), and the run
continues on that tier's queue, where the model repeats the call. The tool therefore never runs on the
small tier. If the hand-back fails, the tool runs where it is.

Manual settings win: a thread or bot size, or a run whose size differs from the default (a webhook
`?size=`, an earlier upsize), is left alone. A webhook size equal to the default cannot be told apart
from no size and is upsized; set it on the bot or thread to pin it.

Cost of the design: the model makes one extra call, and the work moves once per run (the run stays on
the work tier afterwards).

## Settings

| Variable                  | Default            | Meaning                                                               |
| ------------------------- | ------------------ | --------------------------------------------------------------------- |
| `RUN_FUNCTION_TIMEOUT_MS` | `900000`           | function timeout the deadline is measured against                     |
| `RUN_CONTINUE_AT`         | `0.8`              | share of the timeout after which a turn continues in a new invocation |
| `RUN_AUTO_UPSIZE`         | on                 | move a default-tier run to the work tier at its first work tool       |
| `RUN_UPSIZE_TOOLS`        | `shell,write_file` | the work tools                                                        |
| `LAMBDA_RUN_SIZE_WORK`    | `2gb`              | the work tier                                                         |

## Lambda durable functions

Durable functions would also carry a long run over several invocations, with the platform doing the
checkpointing and replay. We keep our own continuation:

- A run's state is already durable in our database (turn checkpoint, lease fence, `wakeAt`), and
  takeovers, approvals, steering and the reconciler all work from it. Durable functions would be a
  second source of truth beside it.
- Durable functions replay code from the top and need it deterministic. A model call and a tool call
  are neither, so each would be wrapped as a recorded step, rewriting the run loop rather than
  plugging into the existing hand-back seam.
- Our runs also run on Docker/EC2 and Postgres, where the same hand-back is what makes deploys and
  stops safe. A durable function path would be AWS only.
- The cost of ours is the 20% margin and a bus round trip per continuation.

Durable functions look clearly better only for a flow whose steps are short and deterministic, or one
that waits a long time for outside events; neither describes a run. Not benchmarked; revisit if the
margin or round trips show up in the idle or latency measurements.

## Not done here

- Nothing has run on a deployed stack; the unit tests drive the Pi runtime with a scripted model.
- The function environment (database URL and secrets) is provisioned by the deployability work, see
  `docs/deploy-s1-s4.md`.
