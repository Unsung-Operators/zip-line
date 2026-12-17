import type { DynamoHandle } from "./client.js";
import { createDynamoHandle } from "./client.js";
import { ensureMainTable } from "./tables.js";

/** DynamoDB Local (or any endpoint) from `DYNAMODB_ENDPOINT`; tests skip when it is not set. */
export const dynamoTestEndpoint = process.env.DYNAMODB_ENDPOINT;

export async function createTestHandle(): Promise<DynamoHandle> {
  const handle = await createDynamoHandle({
    ...process.env,
    DYNAMODB_TABLE: process.env.DYNAMODB_TEST_TABLE ?? "zipline-dal-test",
  });
  await ensureMainTable(handle.client, handle.table);
  return handle;
}
