# D1/D2: the DynamoDB chat turn (executor side)

`createDynamoChat` (`packages/adapters/src/runs/dynamo-chat/dynamo-chat-turn.ts`) runs one chat turn
of a DynamoDB-only deployment with no Prisma: it claims the run's lease (`RunLeaseStore`), reads the
bot (`BotStore`) and the thread's history (`MessageStore`), calls the agent runtime with the bot's
instructions, and finalizes through the DynamoDB `ThreadEvents` (reply and run outcome in one
step). It returns `{ events, runTurn }`; `events` is the same `ThreadEvents` the API sends through.

## What a turn does

1. Reads the run; a missing, finished or cancelled run is `skipped`.
2. Claims and starts the lease (a held lease is `skipped`; a lost start is `lost`), sets `startedAt`,
   appends `run.started`, and heartbeats every third of the lease (default 120 s).
3. History is the thread's messages before the run's source message, oldest first (default 40); the
   source message text is the prompt. Bot messages are `assistant`.
4. The model comes from the run, then the bot, then `CHAT_MODEL_PROVIDER` / `CHAT_MODEL_ID`; the key
   is `<PROVIDER>_API_KEY` in the environment (the secret's name only; DynamoDB has no connection
   store yet).
5. The reply text is stored as one text block. A failure finalizes the run as `failed` with the error
   (500 characters). A lost lease writes nothing more.

## Not covered (by design, chat-only)

Tools, steering, checkpoints and continuations past one invocation, usage and credit accounting,
reply tool history, notifications, routines, wakeups, browser routing and reconciler scans. A turn
that dies with its function is not retried until a reconciler exists (lease expiry only).

## Flag and default

Nothing selects it yet; the next PR wires the API and the executor Lambda behind
`CHAT_STORE_MODE=dal` with `DB_BACKEND=dynamodb`. Defaults are unchanged.

## Tests

`dynamo-chat-turn.dynamodb.test.ts` runs against DynamoDB Local in the CI unit shards: two turns
with history and instructions, reply persistence, a repeated call, and a failed provider.
