// Creates the main DynamoDB table on DynamoDB Local (or any endpoint) for development:
//   DYNAMODB_ENDPOINT=http://localhost:8000 DYNAMODB_TABLE=zipline-dev tsx packages/dal/src/cli/create-table.ts
// Deployed stacks get the table from CDK (infra/cdk).
import { createDynamoHandle } from "../dynamodb/client.js";
import { ensureMainTable } from "../dynamodb/tables.js";

const handle = await createDynamoHandle();
await ensureMainTable(handle.client, handle.table);
console.log(`Table ${handle.table} is ready.`);
