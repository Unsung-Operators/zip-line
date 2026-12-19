import { randomUUID } from "node:crypto";
import { createAuth } from "@rakazo/auth";
import { createBusFromEnv } from "@rakazo/bus";
import { deploymentRunSize } from "@rakazo/contracts";
import {
  BOT_STORE,
  createDalFromEnv,
  createDynamoHandle,
  createDynamoThreadEvents,
  MAIN_CHAT_STORE,
  MESSAGE_STORE,
  RUN_LEASE_STORE,
  RUN_RECORD_STORE,
} from "@rakazo/dal";
import type { PrismaClient } from "@rakazo/db";
import { SpacePausedError } from "@rakazo/db";
import { Hono } from "hono";
import { requestSessions } from "../auth/request-session.js";
import { authStores, spaceDirectory } from "../auth/workspaces.js";
import type { AppEnv } from "../env.js";
import { dynamoChatRoutes } from "./dynamo-chat-routes.js";

/** `CHAT_STORE_MODE=dal` with `DB_BACKEND=dynamodb`: the API serves the DynamoDB chat path alone. */
export function dynamoChatEnabled(env: Record<string, string | undefined>): boolean {
  return env.CHAT_STORE_MODE === "dal" && env.DB_BACKEND === "dynamodb";
}

/** A database that is not there: anything that reaches for PostgreSQL fails loudly, not silently. */
function noPostgres(): PrismaClient {
  return new Proxy(
    {},
    {
      get(_target, property) {
        if (property === "then") return undefined;
        throw new Error(
          `PostgreSQL is not available in a DynamoDB-only deployment (${String(property)})`,
        );
      },
    },
  ) as PrismaClient;
}

/** The run's hand-off to its executor: `run.continue` on the bus, to the queue of the run's size tier. */
function busRunStarter(env: Record<string, string | undefined>) {
  let bus: ReturnType<typeof createBusFromEnv> | undefined;
  return async (run: { spaceId: string; runId: string }) => {
    bus ??= createBusFromEnv(env);
    await bus.publish(
      "bus",
      run,
      { kind: "run.continue", size: deploymentRunSize(env) },
      { idempotencyKey: `run:${run.runId}:${randomUUID()}` },
    );
  };
}

/**
 * The API of a DynamoDB-only deployment (D1/D2, epic #1): the sign-in routes of the auth library, the
 * chat routes, and nothing else. It never opens PostgreSQL; the rest of the product stays on
 * `createApp`. Needs `DB_BACKEND=dynamodb`, `AUTH_STORE_MODE=dal` and `SPACE_DIRECTORY_MODE=dal`.
 */
export async function createDynamoChatApp(
  appEnv: AppEnv,
  env: Record<string, string | undefined> = process.env,
): Promise<Hono> {
  const dal = await createDalFromEnv({ env });
  if (dal.backend !== "dynamodb")
    throw new Error("The DynamoDB chat API needs DB_BACKEND=dynamodb");
  if (env.AUTH_STORE_MODE !== "dal" || env.SPACE_DIRECTORY_MODE !== "dal") {
    throw new Error("The DynamoDB chat API needs AUTH_STORE_MODE=dal and SPACE_DIRECTORY_MODE=dal");
  }
  const prisma = noPostgres();
  const auth = createAuth(prisma, {
    ...authStores(dal, env),
    passwordAuth: appEnv.passwordAuth,
    secret: appEnv.authSecret,
    baseURL: appEnv.authUrl,
    webOrigin: appEnv.webOrigin,
    signupsEnabled: appEnv.signupsEnabled,
    signupAllowlist: appEnv.signupAllowlist,
    extraOrigins: appEnv.extraAuthOrigins,
  });
  const { sendRenewedCookies, sessionActor } = requestSessions({
    auth,
    prisma,
    directory: spaceDirectory(dal, env),
  });
  const messages = dal.store(MESSAGE_STORE);
  const events = createDynamoThreadEvents({
    handle: await createDynamoHandle(env),
    messages,
    runs: dal.store(RUN_RECORD_STORE),
    leases: dal.store(RUN_LEASE_STORE),
  });
  const app = new Hono();
  app.use("*", sendRenewedCookies);
  app.get("/api/health", (c) => c.json({ ok: true }));
  app.on(["GET", "POST"], "/api/auth/*", (c) => auth.handler(c.req.raw));
  app.route(
    "/",
    dynamoChatRoutes({
      actorOf: sessionActor,
      bots: dal.store(BOT_STORE),
      chats: dal.store(MAIN_CHAT_STORE),
      messages,
      events,
      startRun: busRunStarter(env),
    }),
  );
  app.onError((error, c) =>
    error instanceof SpacePausedError
      ? c.json({ error: "space_paused" }, 403)
      : c.json({ error: "internal" }, 500),
  );
  return app;
}
