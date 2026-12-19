# Zip Line serverless infrastructure (CDK)

AWS CDK (TypeScript, aws-cdk-lib v2) for the serverless deployment from epic #1. The EC2/Docker
deployment is separate and untouched; nothing here runs unless this stack is deployed.

This package is a **standalone pnpm project** (its own `pnpm-workspace.yaml` and lockfile) so the
monorepo lockfile and the nightly rakazo -> zip-line merge are unaffected.

```sh
cd infra/cdk
pnpm install
pnpm run test     # assertions on the synthesized template
pnpm run synth    # no AWS credentials needed: account and region are fixed, no lookups
```

## Settings

| Variable                     | Default        | Meaning                                                                                          |
| ---------------------------- | -------------- | ------------------------------------------------------------------------------------------------ |
| `ZIPLINE_STAGE`              | `nonprod`      | Stage; every stack, role, function, table, queue and bucket name starts with `zipline-<stage>-`. |
| `ZIPLINE_AWS_ACCOUNT`        | `840854325365` | Target account (command center).                                                                 |
| `ZIPLINE_AWS_REGION`         | `us-east-1`    | Target region.                                                                                   |
| `ZIPLINE_LOG_RETENTION_DAYS` | `14`           | CloudWatch log retention.                                                                        |

## What it creates (stack `zipline-<stage>-serverless`)

- SNS topic `-bus` fanning out to SQS queues `-jobs`, `-wakeups`, `-fanout` (raw delivery,
  filtered by the `kind` message attribute) and one `-run-<size>` queue per executor size (filtered by
  `kind` and `size`), each with a DLQ.
- DynamoDB tables `-main` (pk/sk + gsi1, TTL, stream) and `-ws-connections`, on demand.
- S3 buckets `-workspace-cache-<account>` (30-day expiry) and `-payloads-<account>` (7-day), private.
- Placeholder Lambdas (inline code): `-api` behind an HTTP API, `-socket` behind a WebSocket API,
  `-worker` on the jobs/wakeups/fanout queues, and run executors per size tier
  (`-executor-<size>`, 15 min; sizes from `ZIPLINE_RUN_SIZES`, default 256 MB to 10 GB, see `docs/s3-run-executor-lambda.md`). The executors run the real worker once `scripts/build-executor-lambda.mjs` has bundled it; `-socket` runs the real router (#7) once `scripts/build-socket-lambda.mjs` has bundled it (the `build` step in `cdk.json`, needs the repo's dependencies installed).
- EventBridge Scheduler group `-routines` and role `-scheduler` (may publish to the bus only).
- Least-privilege grants per function, log groups with retention. No VPC, NAT, EC2, RDS or EFS.

## Deploying

`.github/workflows/zipline-cdk.yml` runs test + synth on PRs and `cdk deploy` on push to `main`,
using GitHub OIDC to assume `arn:aws:iam::840854325365:role/zipline-nonprod-github-deploy`
(no stored AWS secrets). The stack uses the default synthesizer: the deploy role assumes the CDKToolkit
bootstrap `cdk-*` roles, and CloudFormation runs with the `zipline-nonprod-cfn-exec` policy.

## Idle cost

Everything is pay-per-request: Lambda, API Gateway (HTTP + WebSocket), SNS, SQS, DynamoDB on demand,
Scheduler and S3 all bill per use. At idle the only charges are storage (S3 objects, DynamoDB items,
CloudWatch logs), which are cents per month for a non-production stack. Target: about $0 at idle.

## Web front end on S3 + CloudFront (#12)

Set `ZIPLINE_WEB_HOSTING=s3` (default `docker`, which keeps today's web image and adds nothing).
The stack then adds a private bucket `zipline-<stage>-web-<account>` behind CloudFront with origin
access control. A CloudFront Function rewrites extension-less paths to `/index.html` (SPA deep
links); `/api/*`, `/rpc/*` and `/.well-known/*` go to the HTTP API, so the app keeps calling its
API same-origin with no build-time base URL. `scripts/publish-web.sh` uploads `apps/web/dist`
with `assets/` immutable for a year and everything else `no-cache`, then invalidates. The deploy
workflow sets `ZIPLINE_WEB_HOSTING=s3` for nonprod and publishes after `cdk deploy`. The Docker
web image is unchanged. WebSocket streaming goes to the stack's WebSocket API URL once #7 lands.
