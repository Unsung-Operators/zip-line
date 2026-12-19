# S2: API on Lambda (#13)

The API runs on AWS Lambda behind the HTTP API of the serverless stack. Everything below is opt-in:
the server (`apps/api/src/index.ts`) is unchanged, and no variable here changes a default.

## What ships

- **Handler** `apps/api/src/lambda/handler.ts`: wraps `createApp` with `hono/aws-lambda` (HTTP API
  payload v2). The app is built once per execution environment; a cold start logs
  `api lambda cold start` with `lambda.init_ms`. A failed init is not cached.
- **Bundle** `infra/cdk/scripts/build-api-lambda.mjs` (run by the CDK `build` step beside the
  socket bundle) writes `infra/cdk/dist/api/index.js`. Without dependencies installed it keeps the
  placeholder handler, so `cdk synth` still works.
- **CDK** `serverless-stack.ts` uses that bundle for the API function when it exists.
  `ZIPLINE_CORS_ORIGINS` (comma-separated) adds HTTP API CORS with credentials, so session cookies
  work from the web origin; unset adds none.
- **Run size** `apps/api/src/lambda/run-size.ts`: the webhook route reads `?size=` or `x-run-size`
  with `RUN_EXECUTOR=lambda` or a `LAMBDA_RUN_SIZES` list, and answers 400 for a size that is not offered.
  Unset reads nothing. Resolution and recording are in `docs/s3-run-executor-lambda.md`.

## Already in place from earlier work

- `POST /api/realtime/ticket` (needs `REALTIME_WS_SECRET`) and the WebSocket fanout
  (`REALTIME_DRIVER=websocket`); see `docs/serverless-realtime.md`.

## Not done here

- **SSE endpoints** (`public-api-routes.ts`, `page-app-routes.ts`) cannot stream through an HTTP
  API. Clients on Lambda should use the WebSocket; a refusal or WebSocket alternative is a follow-up.
- **Presigned S3 upload** is not included: it needs `@aws-sdk/s3-request-presigner` in the
  lockfile, which could not be regenerated on the build machine (1 GB memory limit). The API
  function already has read/write on the payloads bucket.
- No local lint or typecheck ran for this change; CI is the check.
