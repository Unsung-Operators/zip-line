import type { DynamoDBClient } from "@aws-sdk/client-dynamodb";

/** The main table's schema. CDK provisions the same shape in infra/cdk; this is for local setup and tests. */
export const MAIN_TABLE_SCHEMA = {
  keys: [
    { name: "pk", type: "HASH" },
    { name: "sk", type: "RANGE" },
  ],
  attributes: [
    { name: "pk", type: "S" },
    { name: "sk", type: "S" },
    { name: "gsi1pk", type: "S" },
    { name: "gsi1sk", type: "S" },
  ],
  index: { name: "gsi1", hash: "gsi1pk", range: "gsi1sk" },
  ttlAttribute: "ttl",
} as const;

/** Creates the main table if it does not exist (DynamoDB Local, tests). Idempotent. */
export async function ensureMainTable(client: DynamoDBClient, table: string): Promise<void> {
  const { CreateTableCommand, DescribeTableCommand } = await import("@aws-sdk/client-dynamodb");
  try {
    await client.send(new DescribeTableCommand({ TableName: table }));
    return;
  } catch (error) {
    if ((error as { name?: string }).name !== "ResourceNotFoundException") throw error;
  }
  const schema = MAIN_TABLE_SCHEMA;
  // Another process may create it between the describe and this call; that is fine.
  await client
    .send(
      new CreateTableCommand({
        TableName: table,
        BillingMode: "PAY_PER_REQUEST",
        KeySchema: schema.keys.map((key) => ({ AttributeName: key.name, KeyType: key.type })),
        AttributeDefinitions: schema.attributes.map((attribute) => ({
          AttributeName: attribute.name,
          AttributeType: attribute.type,
        })),
        GlobalSecondaryIndexes: [
          {
            IndexName: schema.index.name,
            KeySchema: [
              { AttributeName: schema.index.hash, KeyType: "HASH" },
              { AttributeName: schema.index.range, KeyType: "RANGE" },
            ],
            Projection: { ProjectionType: "ALL" },
          },
        ],
      }),
    )
    .catch((error: unknown) => {
      if ((error as { name?: string }).name !== "ResourceInUseException") throw error;
    });
}
