#!/usr/bin/env node
// Bundles the WebSocket Lambda (packages/adapters/src/notifications/websocket/lambda-entry.ts) into infra/cdk/dist/socket/index.js.
// Deploy with ZIPLINE_SOCKET_CODE_DIR=infra/cdk/dist/socket so the stack uses it instead of the
// placeholder handler. Run from the repo root: node infra/cdk/scripts/build-socket.mjs
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = fileURLToPath(new URL("../../..", import.meta.url));

await build({
  absWorkingDir: root,
  entryPoints: ["packages/adapters/src/notifications/websocket/lambda-entry.ts"],
  outfile: "infra/cdk/dist/socket/index.js",
  bundle: true,
  platform: "node",
  target: "node22",
  format: "cjs",
  sourcemap: true,
  logLevel: "info",
  // The router only needs createDynamoHandle; the DAL index would pull in every store, Prisma
  // included, so the bundle points at the DynamoDB client module alone.
  alias: { "@rakazo/dal": "./packages/dal/src/dynamodb/client.ts" },
  // The Lambda runtime provides the AWS SDK v3.
  external: ["@aws-sdk/*"],
});
