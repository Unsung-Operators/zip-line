import { loadSecretEnv } from "@rakazo/adapters";
import { createServiceLogger, SERVICE_NAMES } from "@rakazo/logging";
import { handle } from "hono/aws-lambda";
import { createApp } from "../app.js";
import { createDynamoChatApp, dynamoChatEnabled } from "../chat/dynamo-chat-app.js";
import { loadEnv } from "../env.js";

type LambdaHandler = ReturnType<typeof handle>;

let cached: Promise<LambdaHandler> | undefined;

/** Builds the app once per execution environment and logs how long the cold start took. */
async function init(): Promise<LambdaHandler> {
  const started = Date.now();
  // DATABASE_URL and the other secrets come from ZIPLINE_ENV_SECRET_ARN before the app reads its env.
  await loadSecretEnv();
  const logger = createServiceLogger({ service: SERVICE_NAMES.api });
  // With CHAT_STORE_MODE=dal on DynamoDB the API is the chat path alone and never opens PostgreSQL.
  if (dynamoChatEnabled(process.env)) {
    // loadEnv insists on a DATABASE_URL that nothing here connects to.
    const appEnv = loadEnv({ DATABASE_URL: "postgresql://unused.invalid/none", ...process.env });
    logger.info("api lambda cold start", {
      "lambda.init_ms": Date.now() - started,
      mode: "dynamodb-chat",
    });
    return handle(await createDynamoChatApp(appEnv));
  }
  const { app } = await createApp({ ...loadEnv(), logger });
  logger.info("api lambda cold start", { "lambda.init_ms": Date.now() - started });
  return handle(app);
}

/**
 * API Lambda entry (S2, #13), bundled by `infra/cdk/scripts/build-api-lambda.mjs`. API Gateway
 * HTTP API (payload v2) events go through the same Hono app the server runs. A failed init is not
 * cached, so the next invocation retries.
 */
export const handler: LambdaHandler = async (event, context) => {
  cached ??= init().catch((error) => {
    cached = undefined;
    throw error;
  });
  return (await cached)(event, context);
};
