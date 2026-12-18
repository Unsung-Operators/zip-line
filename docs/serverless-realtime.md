# Serverless realtime fanout (B3, #7)

Design note. JD chose API Gateway v2 WebSockets (2026-12-15); AppSync Events and SSE through Lambda
response streaming were not built.

## Choice

| Need                       | How                                                                                       |
| -------------------------- | ----------------------------------------------------------------------------------------- |
| Cost at idle               | API Gateway bills per message and connection minute; nothing runs with no clients.        |
| No permanent DB connection | Connection ids and the event log live in DynamoDB. `PostgresRealtimeFanout` is untouched. |
| Reconnect                  | The client resubscribes with the last event id; the server replays from the log.          |
| Auth                       | `$connect` runs the existing session check; each subscribe is authorised per topic.       |

## Pieces

- `WebSocketRealtimeFanout` (`packages/adapters/src/notifications/websocket/`) implements `RealtimeFanout`.
  `publish` appends to the event log, pushes `PostToConnection` to every connection on the topic, calls
  in-process subscribers, and relays to other processes over the bus (`realtime.signal`).
- `createSocketRouter` handles `$connect`, `$disconnect`, `$default` (subscribe, unsubscribe, ping).
  Subscribe registers the connection first, then replays after `since`, so no event falls in the gap.
- DynamoDB items (all `SYS#`, table `ttl`): `SYS#WsConn#<id>` (owner, `#`; topics `Topic#<topic>`, indexed on
  `gsi1` by `SYS#WsTopic#<topic>`) expire after about 2 hours; `SYS#WsEvent#<topic>` events expire after 10 minutes.
- `createRealtimeSocket` (`packages/chat-ui/src/realtime-socket.ts`) is the browser client: backoff reconnect,
  resubscribe with `since`, duplicate suppression by id.

## Selecting it

`REALTIME_DRIVER=websocket`, `REALTIME_WS_ENDPOINT`, `DYNAMODB_TABLE`, `BUS_DRIVER=aws`. Default is unchanged.

## Sign-in and topic authorization

The session lives in the API (Better Auth on Postgres), so the socket Lambda never reads it.

1. The browser calls `POST /api/realtime/ticket` (session required). The API returns `{ url, ticket }`:
   a 60-second HMAC-signed ticket naming the user and the Space they act in, plus `REALTIME_WS_URL`.
2. The browser opens `wss://.../<stage>?ticket=...`. `$connect` verifies the signature only; a bad or
   expired ticket gets 401. The owner stored for the connection is the user and Space.
3. Each subscribe is checked by `createTopicAuthorizer`: `chat-alerts:`, `organization-changes:` and
   `roster-user:` topics must name the user; `space-changes:` and `roster-space:` must name the ticket's
   Space; `thread:` is looked up in DynamoDB (`T#<space>#Thread#<id>`) and a private chat must be the
   user's own. Every other topic (run, lease, secret-store, and so on) is refused.

A ticket is single purpose but not single use; its 60-second life is the limit. The client fetches a
fresh one for every connection (`createRealtimeSocket`'s `open` may be async).

## Infrastructure

`infra/cdk` already had the WebSocket API with `$connect`, `$disconnect` and `$default` routes and
`ManageConnections` for the worker, socket and executor Lambdas. This slice adds, to the socket Lambda:
write access to the main table, `DYNAMODB_TABLE`, `REALTIME_WS_ENDPOINT` and `REALTIME_TICKET_SECRET`
(a Secrets Manager secret, `zipline-<stage>-realtime-ticket`, passed as a CloudFormation dynamic
reference so the value is not in the template).

The Lambda keeps the placeholder until a bundle is built:

```sh
node infra/cdk/scripts/build-socket.mjs            # writes infra/cdk/dist/socket/index.js
ZIPLINE_SOCKET_CODE_DIR=infra/cdk/dist/socket pnpm --dir infra/cdk cdk:deploy
```

The API needs `REALTIME_TICKET_SECRET` (the same secret value) and `REALTIME_WS_URL` (the stack's
`WebSocketUrl` output) as well as `REALTIME_DRIVER=websocket`.

## Not done

Wiring the web app's live hooks to `createRealtimeSocket` and the ticket route; running the build in
the deploy workflow (a `.github` change for Chase); payloads over 100 KB are rejected; a real deploy
has not been exercised.
