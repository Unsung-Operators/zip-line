# DAL: threads, sub-threads and history (D2, epic #1, part 2)

Stores in `packages/dal/src/threads`. Each has a Postgres implementation that wraps today's code and a DynamoDB implementation; one contract (`packages/dal/src/contract`) runs against both (`VERIFY_DATABASE` for Postgres, `DYNAMODB_ENDPOINT` for DynamoDB Local). The DynamoDB key design of each store is documented at the top of its `*.dynamodb.ts` file; this page lists the access patterns.

| Store                | Operations                                                                                      | Postgres                               | DynamoDB keys                                                                                                                                                                                                             |
| -------------------- | ----------------------------------------------------------------------------------------------- | -------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ThreadHistoryStore` | `seqOf`, `pageBefore`, `window`, `hasOlder`, `lastActivity`                                     | `messages` by `(threadId, seq)`        | message item `T#<space>#Thread#<id>` / `Msg#<seq, 10 digits>`; message id to seq via `gsi1pk = T#<space>#Message#<id>`; last activity is a backwards `Limit 1` Query per chat                                             |
| `ThreadUnreadStore`  | `markUnreadFrom`, `markUnreadForMembers` (the unread fan-out)                                   | `thread_reads` upsert, thread row held | the member read item `Read#<userId>` in the thread partition; one UpdateItem per recipient, no roster read                                                                                                                |
| `SubThreadStore`     | `create`, `get`, `list`, `listOpen`, `rename`, `close`, `reopen`, `openForWork`, `closeForWork` | `threads` rows with a parent           | thread item; children by `gsi1pk = T#<space>#SubThreads#<parent>`; open sidebar index `T#<space>#SubThreadsOpen#all`; key uniqueness by a `Key#<key>` marker in the parent partition, written in the creating transaction |

## Not in this part

- The in-transaction fan-out inside message creation (`createThreadMessageInTransaction`) still calls `markThreadUnreadForMembers` directly: it moves with the message store, which owns the append transaction. `ThreadUnreadStore.markUnreadForMembers` takes the resolved recipients so DynamoDB needs no roster scan; the roster comes from the spaces area.
- `subThreadRunStates`, `botRunStatuses`, `withLatestBotRuns` and `countUnreadInboxChats` read runs, bots and groups; they convert with those areas.
- DynamoDB `reopen` only clears `closedAt`; the `thread.meta` reopened event belongs to the event store.
- Callers inside run assembly (`openSubThreadForWork` in a transaction) stay on the Postgres function for the same reason.
