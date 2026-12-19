# D2: thread events on DynamoDB (chat-only turn)

`createDynamoThreadEvents` (`packages/dal/src/threads/thread-events.dynamodb.ts`) implements the
`ThreadEvents` interface of `@rakazo/db` for one chat turn: `sendUserMessage`, `append`,
`finalizeRun`, `follow`, `notify`. It composes `MessageStore`, `RunRecordStore` and `RunLeaseStore`.

## Key design

- Events live in the thread's partition (`T#<space>#Thread#<thread>`), `sk = Evt#<seq, 10 digits>`.
  The thread item carries `nextEventSeq` next to `nextMessageSeq`.
- An append is one transaction: counter moves from the value read, the event is put, and for a run's
  event the run item is condition-checked in the same write (not cancelled; fence and owner match;
  an activity marker also needs the run running). A failed run check raises `RunHistoryWriteError`;
  a lost counter race reads again.
- The first response time is set once with a conditional update on the run item.
- Tasks are `T#<space>#Task#<id>` items; `SYS#ThreadSpace#<thread>` points a thread at its space,
  because `follow(threadId, cursor)` is not given one. `follow` polls the log by sequence.
- `sendUserMessage` replays by client nonce: message by thread nonce, run by `send:<messageId>`.
  A repeated send resumes where the first stopped.
- `finalizeRun`: checks the holder's lease, writes the reply once (nonce `reply:<runId>`), releases
  the lease to completed or failed, sets the run's completion, the task status, then the events.

## Not covered (throws or does nothing, never guesses)

Steering a run that is already working (a second message while the bot has an active run is refused
with `DynamoChatUnsupportedError`, unless `allowParallelRun`), send claims, cross-space sends,
`linkMessageToRun`, clearing a thread, user-input and takeover pauses, run attempts, routine items,
tool-call history on the reply, and deleting transient events at finalize. Steering is the first gap
to close before real use.

## Flag and default

Nothing selects it yet; the chat-path module (next PR) picks it under a flag with
`DB_BACKEND=dynamodb`. Defaults are unchanged.

## Tests

`thread-events.dynamodb.test.ts` runs against DynamoDB Local in the CI unit shards: a full turn
(send, claim, start, event, finalize, follow), nonce replay, the active-run refusal, a stale lease
rejected on append and finalize, and a cancelled run's events.
