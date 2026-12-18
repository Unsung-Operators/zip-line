import { createSocketLambdaHandler } from "./lambda-handler.js";

type SocketEvent = Parameters<Awaited<ReturnType<typeof createSocketLambdaHandler>>>[0];

let router: ReturnType<typeof createSocketLambdaHandler> | undefined;

/** AWS Lambda entry for the WebSocket API (B3, #7); bundled by `infra/cdk/scripts/build-socket.mjs`. */
export async function handler(event: SocketEvent) {
  router ??= createSocketLambdaHandler(process.env);
  return (await router)(event);
}
