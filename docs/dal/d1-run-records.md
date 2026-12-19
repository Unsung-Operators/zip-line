# D1: run records on DynamoDB (chat-only slice)

Scope of the first DynamoDB-only run: sign in, open a thread, send a message, the run executes,
the reply persists. Routines, wakeups, notifications, browser routing and reconciler scans stay on
Postgres behind their flags.

## RunRecordStore

`packages/dal/src/runs/run-record-store.ts`. What a chat turn needs of a run beyond the lease:
`create` (with a client nonce guard), `get`, `getByNonce`, `update` of descriptive fields
(checkpoint, run size, model, error, timestamps) and `listByThread`. Status and lease fields are
never changed here; they stay in `RunLeaseStore`, which addresses the same item.

## DynamoDB key design

- Run: `T#<space>#Run#<runId>`, `sk = #`, the same item `RunLeaseStore` keeps, so a run created here
  is claimed there. It carries the descriptive attributes (times are epoch ms).
- Nonce: `T#<space>#RunNonce#<encoded nonce>` holds the run id. It is written in the same
  transaction as the run with an absence condition, so a repeated nonce returns the first run.
- Thread list: `T#<space>#ThreadRuns#<thread>`, `sk = Run#<createdAt>#<runId>`; it holds the run id
  only, so it never goes stale, and `listByThread` reads it backwards and batch-gets the runs.
- A routine run also bumps the routine's busy count in the same transaction (D6).

## Flag and default

Nothing selects this store yet: callers still use Prisma, and the store is registered for both
backends (`RUN_RECORD_STORE`). The chat-path module that uses it is selected by a flag in a later PR,
so defaults are unchanged.

## Not covered

Tasks, attempts, steering, effects, wakeups and browser routing. The D4 bot writes (`BotStore`
already exists) move with the chat-path module, because the same callers read and write both.

## Tests

One contract for both backends (`contract/run-record-contract.ts`): create and read back, nonce reuse,
update and clear without touching the lease, newest-first listing with status filter, and a run made
here claimed by the lease store. The DynamoDB run is part of the CI unit shards (DynamoDB Local).
