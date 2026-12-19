# S3: run executor on Lambda (#14)

Agent runs can execute on Lambda functions of several sizes. Everything is off by default: with
`RUN_EXECUTOR` unset (or `local`) a run starts in the API or worker process exactly as before.

## Switching it on

`RUN_EXECUTOR=lambda` on the API and worker (the CDK stack sets it with `ZIPLINE_RUN_EXECUTOR=lambda`).
Needs `BUS_DRIVER=aws`. When a run becomes due, `LambdaRunStarter`
(`packages/adapters/src/runs/lambda/lambda-run-starter.ts`) takes the place of the in-process
`RunStarter`: it picks the size, records it on the run, and publishes `run.continue` to the bus topic
`bus` with the attributes `kind=run.continue` and `size=<tier>`.

A run due later is not held in a timer, which would die with its function. Its durable `wakeAt` stays on
the run, and `WAKE_SCHEDULER=aws` or the reconciler starts it when due. A failed publish is logged and
the reconciler recovers the run.

## Size tiers

256 MB, 512 MB, 1, 2, 3, 4, 6, 8 and 10 GB, named `256mb`, `512mb`, `1gb`, ... `10gb`.

- Code list: `packages/contracts/src/runs/run-size.ts`. `LAMBDA_RUN_SIZES` narrows the sizes a
  deployment offers; unset offers all.
- Infra list: `ZIPLINE_RUN_SIZES` (`name=MB` pairs, default the nine above) gives one executor function
  and one SQS queue (`-run-<size>`, filtered on `kind` and `size`) per tier, all running the same code.
  Change the list there to add or drop a tier.
- Default: `LAMBDA_RUN_SIZE_DEFAULT` (CDK: `ZIPLINE_RUN_SIZE_DEFAULT`), `512mb`. The smallest tier that
  runs a chat-only turn still has to be measured on a deployed stack; 512 MB is the expected answer and
  the value used until then. Record the measurement here.

## Which size a run gets

The most specific setting wins: webhook call, then thread, then bot, then the deployment default.

- Webhook: `?size=2gb` or the `x-run-size` header, checked against the offered sizes (400 otherwise). It
  is stored on the run when the delivery starts it, so it wins over the thread and the bot. A delivery
  that steers a run already in progress starts nothing and its size is ignored.
- Thread and bot: `PUT /api/threads/:threadId/run-size` and `PUT /api/bots/:botId/run-size` with
  `{ "size": "2gb" }`, or `{ "size": null }` to follow the next level up. `GET /api/run-size` lists the
  offered sizes and the default. The routes exist only with `RUN_EXECUTOR=lambda` (a 404 otherwise), which
  is how a client hides the setting. Columns: `bots.runSize`, `threads.runSize`, `runs.runSize`
  (additive migration `20270204000000_run_sizes`).
- Recorded: the size used is written to `runs.runSize` when the run is dispatched.

## The executor function

`apps/worker/src/lambda/executor.ts`, bundled by `infra/cdk/scripts/build-executor-lambda.mjs` into
`infra/cdk/dist/executor/index.mjs` (ES module, because the worker's startup awaits at top level). On a
cold start it loads the worker's startup in a mode that builds the job handlers and starts no job host,
reconciler or health check (`AWS_LAMBDA_FUNCTION_NAME` set and `RUN_EXECUTOR=lambda`). Each queue
message runs the worker's `run.continue` handler for its run id, so a turn behaves as it does on a
worker. A failed message is reported as a batch item failure and the queue redelivers it, moving it to
the dead-letter queue after 5 receives.

## Not done here

- **Web and mobile settings.** The API above is what a bot or thread setting calls; the screens (hidden
  when `GET /api/run-size` answers 404) are a follow-up, because they also need new translated strings.
- **Long runs.** The function timeout is 15 minutes. Checkpointing and continuing past it, and moving a
  run up a tier, belong to #15.
- **Database and secrets for the function.** The executor needs the worker's own settings
  (`DATABASE_URL` and so on) in its environment; the stack does not provision them yet.
- **Measured numbers.** Nothing here has run on a deployed stack; CI is the only check so far.
