import { loadSecretEnv } from "@rakazo/adapters";
import { createServiceLogger, SERVICE_NAMES } from "@rakazo/logging";
import { handle } from "hono/aws-lambda";
import { createApp } from "../app.js";
import { loadEnv } from "../env.js";

type LambdaHandler = ReturnType<typeof handle>;

let cached: Promise<LambdaHandler> | undefined;

/** Builds the app once per execution environment and logs how long the cold start took. */
async function init(): Promise<LambdaHandler> {
  const started = Date.now();
  // DATABASE_URL and the other secrets come from ZIPLINE_ENV_SECRET_ARN before the app reads its env.
  await loadSecretEnv();
  const logger = createServiceLogger({ service: SERVICE_NAMES.api });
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
