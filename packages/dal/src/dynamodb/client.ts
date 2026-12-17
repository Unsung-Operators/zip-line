import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";
import type { DynamoDBDocumentClient } from "@aws-sdk/lib-dynamodb";

export type DynamoHandle = {
  readonly doc: DynamoDBDocumentClient;
  /** The low-level client, for table management. */
  readonly client: DynamoDBClient;
  /** Name of the single main table (see `keys.ts`). */
  readonly table: string;
};

type Env = Record<string, string | undefined>;

/**
 * Builds the DynamoDB handle from env: `DYNAMODB_TABLE` (required), `DYNAMODB_ENDPOINT` (for
 * DynamoDB Local) and the standard AWS region and credential variables. The SDK is loaded only
 * when this backend is chosen, so the postgres default never pays for it.
 */
export async function createDynamoHandle(env: Env = process.env): Promise<DynamoHandle> {
  const table = env.DYNAMODB_TABLE;
  if (!table) throw new Error("DB_BACKEND=dynamodb needs DYNAMODB_TABLE.");
  const [{ DynamoDBClient }, { DynamoDBDocumentClient }] = await Promise.all([
    import("@aws-sdk/client-dynamodb"),
    import("@aws-sdk/lib-dynamodb"),
  ]);
  const endpoint = env.DYNAMODB_ENDPOINT;
  const client = new DynamoDBClient({
    ...(endpoint
      ? {
          endpoint,
          region: env.AWS_REGION ?? "us-east-1",
          credentials: { accessKeyId: "local", secretAccessKey: "local" },
        }
      : {}),
  });
  return {
    table,
    client,
    doc: DynamoDBDocumentClient.from(client, { marshallOptions: { removeUndefinedValues: true } }),
  };
}
