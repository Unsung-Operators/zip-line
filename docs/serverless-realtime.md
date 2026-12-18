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

## Not done

CDK for the WebSocket API, routes and IAM; the Lambda that calls `createSocketRouter`; wiring the web app's
live hooks to `createRealtimeSocket`; payloads over 100 KB are rejected.
