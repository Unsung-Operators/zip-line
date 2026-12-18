import { randomUUID } from "node:crypto";
import { describeCreditWalletContract } from "../contract/credit-wallet-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoCreditWalletStore } from "./credit-wallet-store.dynamodb.js";

describeCreditWalletContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const { UpdateCommand } = await import("@aws-sdk/lib-dynamodb");
    const store = createDynamoCreditWalletStore(handle);
    return {
      store,
      newOrganization: async () => `org${randomUUID().replaceAll("-", "")}`,
      seedBalance: async (organizationId, micros) => {
        await store.ensure(organizationId);
        await handle.doc.send(
          new UpdateCommand({
            TableName: handle.table,
            Key: { pk: `SYS#CreditWallet#${organizationId}`, sk: "#" },
            UpdateExpression: "SET balanceMicros = :micros",
            ExpressionAttributeValues: { ":micros": micros },
          }),
        );
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
