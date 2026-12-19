# D3: the DynamoDB-only chat path (API, executor and stack)

With `CHAT_STORE_MODE=dal`, `DB_BACKEND=dynamodb`, `AUTH_STORE_MODE=dal` and
`SPACE_DIRECTORY_MODE=dal` the serverless stack runs a chat with no PostgreSQL and no `DATABASE_URL`.
Unset, nothing changes. The rest of the product keeps using Prisma and is not available in this mode.

## API (`apps/api/src/chat/`)

`createDynamoChatApp` replaces `createApp` in the API Lambda (`apps/api/src/lambda/handler.ts`) when
the flags above are set. It serves:

- `/api/auth/*`: the auth library on the DynamoDB adapter (D4). Password sign-up and sign-in work.
  Email codes, password reset and phone pairing are not offered (they need email and Postgres rows).
- `GET /api/health`.
- `GET /api/chat/bots`, `POST /api/chat/bots {name, instructions?}`: the caller's bots; creating one
  also creates its main chat.
- `POST /api/chat/bots/:botId/messages {text, clientNonce?}`: `ThreadEvents.sendUserMessage`, then a
  `run.continue` message on the bus (topic `bus`, attribute `size`, payload `{spaceId, runId}`).
  Returns `{messageId, runId, threadId}`. A repeated nonce replays and hands the run over again; the
  executor skips a finished run. A second message while a run is active answers 409 `run_active`
  (steering is not built on DynamoDB; the turn would not see the message).
- `GET /api/chat/bots/:botId/messages?limit=`, `GET /api/chat/bots/:botId/events?after=&wait=`: the
  chat, and a long poll of the event log (up to 20 s, the first batch ends it).

Every route finds the bot in the caller's Space and owned by the caller; anything else is 404, no
session is 401, a paused Space 403. `appEnv` comes from `loadEnv`, which insists on a `DATABASE_URL`
that nothing connects to, so a placeholder is supplied; any other code that reaches for Prisma gets
an error naming the deployment mode (`noPostgres`).

## Executor (`apps/worker/src/lambda/chat-executor.ts`)

`executor.ts` hands each queue event to `chatHandler` before it boots the worker, so no Prisma is
built. It runs `createDynamoChat(...).runTurn` (`docs/dal/d1-chat-turn.md`) per message, ends the turn
10 s before the function would time out (recorded as failed), and reports a throwing message to the
queue for redelivery.

## Stack (`infra/cdk`)

`ZIPLINE_CHAT_STORE=dynamodb` (needs `ZIPLINE_ENV_SECRET_ARN`) sets `DB_BACKEND=dynamodb`,
`CHAT_STORE_MODE`, `AUTH_STORE_MODE` and `SPACE_DIRECTORY_MODE=dal` on the API and the executors, no
`DB_POOL_MAX`, and implies `ZIPLINE_RUN_EXECUTOR=lambda`. Both already have the table and the bus.

Names the environment secret must hold (no values here): `AUTH_SECRET`, `BETTER_AUTH_URL`,
`WEB_ORIGIN`, the model's `<PROVIDER>_API_KEY`, and `CHAT_MODEL_PROVIDER` / `CHAT_MODEL_ID` (or set on
the bot). No `DATABASE_URL`, no `ENCRYPTION_KEY` unless a feature needs it.

## Not covered

Steering, tools, usage and credit accounting, notifications, routines, wakeups, the reconciler (a
turn whose function dies stays leased until the lease expires and nothing restarts it), the web UI
(these routes are for a client to call), and anything else under `createApp`.

## Tests

`dynamo-chat-routes.dynamodb.test.ts` (DynamoDB Local in CI) runs the whole path through the routes
with a fake model: create a bot, send, run the turn, read the reply and the events, replay a nonce,
and refuse anonymous or other people's requests. `infra/cdk/test/stack.test.ts` covers the flag.
