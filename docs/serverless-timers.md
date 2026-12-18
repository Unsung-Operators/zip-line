# Database timers and polls (serverless epic B5)

Goal: with the serverless configuration and nothing happening, Postgres (or DynamoDB) sees no traffic. This page lists every timer or poll found in the server code on 2026-12-18 and what happens to it. Inventory method: `setInterval`, `setTimeout` loops, `sleep` retries, leases and heartbeats in `apps/api`, `apps/worker`, `packages/db` and `packages/adapters`; clients (`apps/mobile`, `apps/desktop`, web) are out of scope because they only run while a person has the app open.

Default behaviour is unchanged. Each new mode is chosen by an env variable (see `.env.example`).

## Switches

| Variable                         | Default    | Serverless value | Effect                                                                                                                                                                                          |
| -------------------------------- | ---------- | ---------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WAKE_SCHEDULER` (B2)            | `none`     | `aws`            | Future run and routine wakeups are one-shot timers that exist only while pending.                                                                                                               |
| `RECONCILER_MODE` (B2)           | `interval` | `scheduled`      | No 30 s reconciler timer. Since B5 it also removes the worker's 5 s run-recovery scan timer (`RunWorkerHost`); a scan runs at startup, on a ready notification and on every reconciler trigger. |
| `SWEEP_MODE` (B5)                | `interval` | `scheduled`      | No hourly API sweep timers and no startup sweep; the three sweeps run once per `sweep.hourly` bus message.                                                                                      |
| `WAKEUP_DRIVER=bus` (B1, PR #61) | `graphile` | `bus`            | Graphile Worker's 500 ms poll and LISTEN connections are gone.                                                                                                                                  |

## Inventory

"Idle" means no request, run or open client. Items that only run during a request or a live resource are not idle traffic and stay as they are.

### Fixed in this ticket

| Timer                                                  | Where                                          | Idle DB traffic today      | Disposition                                                                                                         |
| ------------------------------------------------------ | ---------------------------------------------- | -------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| Run recovery scan, every 5 s                           | `RunWorkerHost` (`runs/wakeups/run-wakeup.ts`) | yes, a scan query per tick | `RECONCILER_MODE=scheduled`: no timer. Scans run on start, on `RUN_READY` notifications and per reconciler trigger. |
| Referral email sweep, hourly + at start                | `apps/api/src/app.ts`                          | yes                        | `SWEEP_MODE=scheduled`: runs per `sweep.hourly` message (rare scheduled job).                                       |
| Saved-home retention sweep, hourly + at start          | `apps/api/src/app.ts`                          | yes                        | Same.                                                                                                               |
| Stalled organization deletion sweep, hourly + at start | `apps/api/src/app.ts`                          | yes                        | Same.                                                                                                               |

### Already handled by earlier tickets

| Timer                                                                                                                                                                                      | Disposition                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Run reconciler, 30 s (`job-reconciler.ts`). It also covers media video polling, payment/purchase polling, wallet checks, routine retry notices, home storage cleanup and dead-job pruning. | B2: `RECONCILER_MODE=scheduled` runs one pass per bus trigger (`reconciler.tick`, `run.finished`, `run.lease-expired`, `job.enqueued`). One scheduler tick (rate-based) is the rare job that remains. |
| Graphile Worker poll and LISTEN                                                                                                                                                            | B1 (PR #61, merged).                                                                                                                                                                                  |
| Future run and routine wakeups                                                                                                                                                             | B2 / B4: one-shot EventBridge Scheduler timers while pending.                                                                                                                                         |

### Not idle traffic (no change)

| Timer                                                                                                                                                                   | Why it stays                                                     |
| ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------- |
| Worker health heartbeat, 30 s (`apps/worker/src/health.ts`)                                                                                                             | Writes a local file, no database.                                |
| Event stream catch-up 30 s / 400 ms / 3 s (`packages/db/src/threads/event-stream.ts`)                                                                                   | Runs only while a client has a stream open. Moves to push in B3. |
| Computer boot/suspend waits and boot lease retry (250-500 ms, `computer-lifecycle.ts`, `computer-control.ts`)                                                           | Run only during a boot or suspend request.                       |
| Checkout lease poll 250 ms (`billing/checkout-lease.ts`), connection completion slot wait 2 s (`integrations/connection-complete.ts`)                                   | Run only inside the request that holds them.                     |
| Phone call lease sweep (`phone-call-bridge.ts`), staging heartbeat (`storage/home.ts`), reader heartbeat (`storage/home-object-store.ts`), remote MCP/connector reapers | Exist only while a call, save, export or connection is live.     |
| Messaging send retry sleeps, receipts timeout, team chat startup wait, provider transaction timeout, space teardown timeout                                             | Timeouts inside a request.                                       |
| Deferred migration lock retries                                                                                                                                         | Run once at startup.                                             |

## Gaps (not done here)

- The in-memory job queue's reconciler in `apps/api/src/app.ts` follows `RECONCILER_MODE` (B2 follow-up); with `scheduled` it has no tick publisher, so it is for tests only.
- The home cache/object sweeps (`home-object-store.ts`) run inside the reconciler, so they follow `RECONCILER_MODE`; a worker that is never triggered never sweeps. The hourly `rate()` tick covers this.
- The 30-minute idle verification needs the deployed stack (E1): the Prisma pool and the reconciliation leadership lock still open connections at worker startup until the worker is Lambda-shaped.
- The hourly `sweep.hourly` EventBridge rule and the `reconciler.tick` schedule are in the CDK stack; the Lambda/queue subscriptions that consume them are not (needs the deployed stack).
- Depends on unfinished B2 (#6) being finished for a full serverless configuration, and on D1/D6 for the DynamoDB backend's job rows.
