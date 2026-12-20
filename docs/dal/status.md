# DynamoDB-only status (D1 to D10)

The serverless target is DynamoDB only (free tier): no Postgres or Aurora. A run works on DynamoDB
only when every Prisma call on its path goes through a store. This note records how far that is on
`main`. Counts come from `scripts/checks/no-direct-prisma.baseline.json` (non-test files that still
call Prisma directly); they shrink as areas convert. No secret values appear here.

## Where it stands

- 392 files still call Prisma directly, 15 of them in the testkit.
- Stores with a DynamoDB implementation already exist for run leases (D1), threads, history and
  reads (D2), messages (D3 part 1), computers (D5), routines and scratchpad (D6), credits (D7),
  push registrations and speech spend caps (D9), and message search (D10 part 1).
- Those stores are plugged in behind flags (`DB_BACKEND=dynamodb` plus per-area `*_MODE=dal`). The
  default is unchanged: Postgres.

## What blocks a DynamoDB-only run

The run path (webhook or chat message to API, bus, executor, reply) still reads and writes Prisma in:

- D1 runs: 52 files in `packages/adapters/src/runs` (assembly, lifecycle, tools, turn, wakeups).
- D2/D3 threads and messages: 13 files in `apps/api/src/threads` (send, stop, retry, snapshot,
  message pages, reactions).
- D4 accounts, bots, spaces and sessions: `apps/api/src/{bots,spaces,auth,account}`, `packages/auth`,
  `apps/api/src/routes`, and the space membership checks every request makes. There is no store yet
  for users, sessions, organizations, spaces, members and bots, so no request can be authenticated on
  DynamoDB alone.
- D5, D8, D9: computers (18 files), secrets (15), messaging (13), integrations, MCP, memory.

Until D4 lands, no part of the API works without Postgres, whatever D1 and D2 do. D4 is therefore
the first area on the critical path, ahead of D1 and D2.

## Lambda configuration

The API and executor functions already get the DynamoDB table name and `DB_BACKEND` is set through
the stack's environment secret (see `docs/deploy-s1-s4.md`). Once D1 to D4 are converted the secret
needs no `DATABASE_URL`; until then the serverless stack cannot run without a Postgres.

## D4 progress

- Part 1 (this note: `docs/dal/d4-accounts.md`): the sign-in library's rows on DynamoDB behind
  `AUTH_STORE_MODE=dal`.
- Part 2: spaces and memberships on DynamoDB behind `SPACE_DIRECTORY_MODE=dal` (first-sign-in
  workspace, the space every request opens, its pause flag). Bot, member and invitation writes remain.

## D1 progress

- `RunRecordStore` (`docs/dal/d1-run-records.md`) exists for both backends. No caller uses it yet.
- `createDynamoThreadEvents` (`docs/dal/d2-thread-events.md`): send, append, finalize and follow for a
  chat turn. No caller selects it yet; steering is not covered.
- The chat path (`docs/dal/d1-chat-turn.md`, `docs/dal/d3-chat-path.md`): a Prisma-free executor turn,
  a DynamoDB-only chat API (sign-in, bots, send, read, poll events) and `ZIPLINE_CHAT_STORE=dynamodb`
  in the CDK stack. A bot that is told "hello" can answer with no PostgreSQL. Everything else in the
  product (tools, routines, steering, notifications, the rest of the API) is still Prisma.

## Worker

- `ZIPLINE_WORKER=dynamodb` (`docs/dal/d6-worker.md`): the `-worker` Lambda runs the reconcile pass
  (overdue runs, expired leases, due routines) and `run.continue` / `routine.wakeup` jobs on the table.
