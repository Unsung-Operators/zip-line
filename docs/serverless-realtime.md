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

## Socket Lambda, grants and CDK (slice 2)

- The socket Lambda (`lambda-entry.ts`, wrapped by `createSocketLambda`) runs `createSocketRouter` for every
  route. Connection ids and the replay log use the main table under `SYS#` keys, so it holds no database
  connection and never reads the session store.
- **Auth is signed grants** (`grant.ts`, HMAC-SHA256 with `REALTIME_WS_SECRET`). A signed-in member calls
  `POST /api/realtime/ticket` on the API (session cookie or bearer):
  - no body: a 60 s **connect ticket**, sent as `?ticket=` in the socket URL; `$connect` checks it.
  - `{ "topic": "thread:<id>" }`: the API checks the member may read that topic and returns a 5 min
    **topic grant**, sent as `grant` in the subscribe frame. The Lambda checks the signature, user and topic.
  - Allowed topics: `chat-alerts:` and `roster-user:` for the member's own id, `roster-space:` and
    `space-changes:` for their Space, `thread:` for a thread in their Space that is shared or their own
    private chat. Any other topic kind is refused until it is listed in `realtime-socket-routes.ts`.
  - With no `REALTIME_WS_SECRET` the route is not mounted, so the default deployment is unchanged.
- **CDK** (`infra/cdk`): the socket Lambda gets the main table (read/write), the secret ARN
  (`REALTIME_WS_SECRET_ARN`, read from Secrets Manager at cold start, never in the template), and the
  `$connect`, `$disconnect` and `$default` routes that already existed. The API, worker and executors get
  `REALTIME_WS_ENDPOINT` and `execute-api:ManageConnections`. A new secret `<stage>-realtime-ws-secret` holds the key.
- The Lambda is bundled by `infra/cdk/scripts/build-socket-lambda.mjs`, run as the `build` step in `cdk.json`.
  It needs the repo's dependencies installed (esbuild); without them the Lambda keeps the placeholder handler.
- Client: `createRealtimeSocket` takes `open()` (may be async, to fetch a ticket) and `grantFor(topic)`.

## Not done

The web app's live hooks do not use `createRealtimeSocket` yet. Deploy needs `pnpm install` at the repo root
before `cdk deploy` (a workflow change) and the same secret value in the API's `REALTIME_WS_SECRET`.
Payloads over 100 KB are rejected.
