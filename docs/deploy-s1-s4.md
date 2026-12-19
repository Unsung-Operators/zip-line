# Deploying S1 to S4 (nonprod serverless stack)

What to set, in what order, to run the web front end (S1), the API (S2), the run executor (S3) and
run continuation (S4) on the `zipline-nonprod-serverless` stack. Nothing here is done by the repo
itself: the CDK deploy workflow (`.github/workflows/zipline-cdk.yml`) deploys on every push to `main`
that touches `infra/cdk/**` or `apps/web/**`, and AWS access is gated by Foreman. Every flag below is
off by default, so a deploy with none of them set changes nothing but the function code.

## What each part needs

| Part            | Runs as                                                                  | Needs                                                        |
| --------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------ |
| S1 web          | S3 + CloudFront (`ZIPLINE_WEB_HOSTING=s3`, already set by the workflow)  | nothing more                                                 |
| S2 API          | `zipline-nonprod-api` behind the HTTP API                                | a reachable Postgres, `ENCRYPTION_KEY`, the env secret below |
| S3 executor     | one function and queue per size tier (`zipline-nonprod-executor-<size>`) | the same, plus `ZIPLINE_RUN_EXECUTOR=lambda`                 |
| S4 continuation | inside the executor functions                                            | S3; no extra setting                                         |

## Blockers to check first

1. **Deploy role permissions.** The last deploy run failed with
   `AccessDenied ... cloudformation:DescribeStacks` for `zipline-nonprod-github-deploy`. The role needs
   CloudFormation read/write on `zipline-nonprod-serverless/*` and the CDK bootstrap roles
   (Foreman owns this).
2. **A Postgres the functions can reach.** The stack has no VPC, NAT or RDS, so the database must accept
   TLS connections from the internet (a managed provider, with a pooler in transaction mode if
   possible). Each running function holds up to `ZIPLINE_DB_POOL_MAX` connections (default 2): with 100
   concurrent runs that is 200. Size the pooler for it. The target is DynamoDB only, with no Postgres in the
   serverless deploy; `DB_BACKEND=dynamodb` is not ready (the D-series issues #20 to #29 are open, see
   `docs/dal/status.md`), so until D4 (accounts, sessions, bots) and D1 to D3 land, this stack does
   not run without a Postgres.
3. **The `-worker` function is still a placeholder.** Nothing consumes the `jobs`, `wakeups` and
   `fanout` queues, the reconciler tick or the sweeps. What works without it: a run that is due now
   (a chat message, an immediate webhook) goes API -> bus -> executor and runs, and continues across
   invocations. What does not: runs due later, routines, background jobs (history compaction,
   approval expiry and so on), the reconciler that recovers a lost run message, and fired wake
   timers (`WAKE_SCHEDULER=aws` has no function to receive them). **Leave `WAKE_SCHEDULER` and
   `RECONCILER_MODE` at their defaults until that handler exists**; setting them would create timers
   nobody receives. This is the main gap between "S1 to S4 deployable" and a usable stack.
4. **Executor startup is untested on AWS.** The worker's startup builds sandbox, bus and job
   wiring that was written for a long-lived process. Expect to read the first cold-start logs
   (`/aws/lambda/zipline-nonprod-executor-512mb`) and fix what it trips on.

## Steps

1. **Create the env secret** (once, by hand, in the account; the stack never holds its values):

   ```sh
   aws secretsmanager create-secret --name zipline-nonprod-env \
     --secret-string file://env.json   # then delete env.json
   ```

   `env.json` is one JSON object of environment variables, names in capitals:

   | Key                                                                                | Value                                                                                      |
   | ---------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------ |
   | `DATABASE_URL`                                                                     | the Postgres URL (required)                                                                |
   | `REALTIME_DATABASE_URL`                                                            | direct (non-pooled) URL if `DATABASE_URL` is a transaction pooler                          |
   | `ENCRYPTION_KEY`                                                                   | 64 random hex characters (`openssl rand -hex 32`); keep it, it encrypts stored credentials |
   | `WEB_ORIGIN`                                                                       | the CloudFront URL, `https://...`                                                          |
   | `PI_DEFAULT_PROVIDER` and its key (`OPENROUTER_API_KEY`, `ANTHROPIC_API_KEY`, ...) | the model the runs use                                                                     |

   Anything else from `.env.example` the API needs goes in the same object. A name the function already
   sets (`NODE_ENV`, `RUN_EXECUTOR`, `DB_POOL_MAX`, ...) is not overridden by the secret. The realtime
   grant secret is read from the stack's own secret (`REALTIME_WS_SECRET_ARN`), not from this one.
2. **Run the database migrations** against that Postgres from a machine that can reach it
   (`pnpm db:migrate`, which also registers the job queue; see `docs/self-host-configuration.md`). The functions never
   migrate.
3. **Set the flags in `infra/cdk/deploy.env`** (KEY=value lines; the file ships with every setting
   commented out, so a deploy without edits keeps the defaults). A variable in the environment of
   `cdk deploy` wins over the file. The deploy workflow cannot be edited by the team's GitHub App
   (it lacks the `workflows` permission), so the file is how the flags reach CI.

   | Variable                                                                      | Set to                                                            | Effect                                                                                                                                     |
   | ----------------------------------------------------------------------------- | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ |
   | `ZIPLINE_ENV_SECRET_ARN`                                                      | the secret's full ARN                                             | API and executors read it at cold start, get `NODE_ENV=production`, `DB_POOL_MAX`, the bus, DynamoDB table and `REALTIME_DRIVER=websocket` |
   | `ZIPLINE_CORS_ORIGINS`                                                        | the web origin, only if the web is on another origin than the API | CORS with credentials; leave unset with `ZIPLINE_WEB_HOSTING=s3` (same origin through CloudFront)                                          |
   | `ZIPLINE_RUN_EXECUTOR`                                                        | `lambda`                                                          | S3 on: `RUN_EXECUTOR=lambda`, sizes and bus on the API, worker and executors                                                               |
   | `ZIPLINE_RUN_SIZES`, `ZIPLINE_RUN_SIZE_DEFAULT`                               | optional                                                          | fewer tiers means fewer functions and queues; default 512 MB                                                                               |
   | `ZIPLINE_DB_POOL_MAX`                                                         | optional                                                          | default 2                                                                                                                                  |
   | `ZIPLINE_RUN_CONTINUE_AT`, `ZIPLINE_RUN_AUTO_UPSIZE`, `ZIPLINE_RUN_SIZE_WORK` | optional                                                          | S4 settings, see `docs/s4-run-continuation.md`                                                                                             |

   Turn on in two steps so a failure is easy to place: first `ZIPLINE_ENV_SECRET_ARN` (S2: the API
   answers `/api/...` through the HTTP API), then `ZIPLINE_RUN_EXECUTOR=lambda` (S3 and S4).
4. **Deploy.** Foreman runs or approves the deploy: merge to `main` triggers the workflow, or run it
   from Actions (workflow_dispatch). The CDK `build` step now installs the repo's packages first
   (`infra/cdk/scripts/install-repo.mjs`); before, the API and executor bundles failed to build
   ("Could not resolve @rakazo/...") and the functions kept their placeholder handler. The log line `build-api-lambda: wrote ...` and `build-executor-lambda: wrote ...` must
   appear. The deploy then publishes the web app.
5. **Smoke test**, in order:
   - Open the CloudFront URL; the web app loads (S1).
   - `curl <HttpApiUrl>/health` answers `{"ok":true}`; `aws logs tail /aws/lambda/zipline-nonprod-api` shows
     `api lambda cold start` with `lambda.init_ms` (S2).
   - Sign in, send a chat message to a bot. In `zipline-nonprod-executor-512mb` logs the run starts,
     and `runs.runSize` is `512mb` (S3).
   - Ask for something that needs the shell. The run moves to `2gb` (the message `Not run: this run is
     moving to a larger machine` is in its history) and finishes there (S4 upsize).
   - Set `RUN_FUNCTION_TIMEOUT_MS=60000` and `RUN_CONTINUE_AT=0.3` through the env secret for one
     test run of a long task: the run continues over several invocations (several `run.continue`
     log lines for one run id) and finishes (S4 continuation). Remove both afterwards.

## Idle cost: what to measure

The target is about $0 a month with no traffic (`infra/cdk/README.md`). With the flags on, check
after a day without any request:

- **Lambda invocations and duration**, per function (CloudWatch `Invocations`, `Duration`):
  expect zero for the API and every executor. Any steady invocation means something is polling.
- **SQS**: `NumberOfEmptyReceives` on the `-run-<size>` queues. An SQS event source polls without
  invoking, and that is billed as requests; with 9 tier queues and the default long polling, note
  the total requests per day and multiply by the price per million. If it matters, drop tiers with
  `ZIPLINE_RUN_SIZES`.
- **EventBridge Scheduler**: the one `reconciler.tick` rate schedule publishes every 5 minutes
  (about 8,600 invocations a month) and the hourly sweep rule. Both are cents.
- **Database**: does the Postgres provider scale to zero, and what does it cost when the tick is the only
  thing waking it? (The placeholder worker does not touch it today, so this is 0 until the worker exists.)
- **Storage**: S3 buckets (30 and 7 day expiry), DynamoDB tables, CloudWatch log retention (14 days).
- **Cold start**: `lambda.init_ms` for the API and the executor's first invocation, per size. Record
  them in `docs/s2-api-lambda.md` and `docs/s3-run-executor-lambda.md`, with the smallest tier that
  runs a chat-only turn (the 512 MB default is an assumption until measured).

Also record the S4 numbers: invocations per long run, and the share of runs that upsize.
This is the measurement set for E1 (#30).

## Rolling back

Comment the line out in `infra/cdk/deploy.env` and deploy again: the flag goes back to its default. Turning off
`ZIPLINE_RUN_EXECUTOR` makes the API start runs in-process again; a run already published to a queue is
still taken by its executor, and anything left in the `-run-<size>-dlq` queues can be redriven or
dropped. The env secret and the database are never touched by the stack.
