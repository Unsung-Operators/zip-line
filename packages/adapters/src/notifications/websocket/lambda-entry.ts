import { createApiGatewayPusher } from "./api-gateway-pusher.js";
import { createDynamoSocketStores } from "./dynamo-stores.js";
import { createSocketLambda } from "./lambda-handler.js";

type Env = Record<string, string | undefined>;

async function readSecret(env: Env): Promise<string> {
  if (env.REALTIME_WS_SECRET) return env.REALTIME_WS_SECRET;
  const arn = env.REALTIME_WS_SECRET_ARN;
  if (!arn) throw new Error("Set REALTIME_WS_SECRET_ARN (or REALTIME_WS_SECRET).");
  // The Lambda runtime ships this SDK client, so it is neither a dependency nor bundled.
  const sdk = "@aws-sdk/client-secrets-manager";
  const { SecretsManagerClient, GetSecretValueCommand } = (await import(sdk)) as {
    SecretsManagerClient: new (config: object) => { send(command: unknown): Promise<unknown> };
    GetSecretValueCommand: new (input: { SecretId: string }) => unknown;
  };
  const out = (await new SecretsManagerClient({}).send(
    new GetSecretValueCommand({ SecretId: arn }),
  )) as { SecretString?: string };
  if (!out.SecretString) throw new Error("The WebSocket grant secret is empty.");
  return out.SecretString;
}

/** Bundled into the socket Lambda by `infra/cdk/scripts/build-socket-lambda.mjs`. */
export const handler = createSocketLambda(async () => {
  const env: Env = process.env;
  const table = env.DYNAMODB_TABLE;
  if (!table) throw new Error("The socket Lambda needs DYNAMODB_TABLE.");
  const [{ DynamoDBClient }, { DynamoDBDocumentClient }] = await Promise.all([
    import("@aws-sdk/client-dynamodb"),
    import("@aws-sdk/lib-dynamodb"),
  ]);
  const doc = DynamoDBDocumentClient.from(new DynamoDBClient({}), {
    marshallOptions: { removeUndefinedValues: true },
  });
  const stores = await createDynamoSocketStores({ doc, table });
  return {
    secret: await readSecret(env),
    ...stores,
    pusherFor: (endpoint) => createApiGatewayPusher({ endpoint }),
  };
});
