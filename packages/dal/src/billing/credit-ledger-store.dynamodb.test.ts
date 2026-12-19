import { randomUUID } from "node:crypto";
import { describeCreditLedgerContract } from "../contract/credit-ledger-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import {
  createDynamoCreditLedgerStore,
  DYNAMO_CREDIT_RESERVE_LOT_LIMIT,
} from "./credit-ledger-store.dynamodb.js";
import { createDynamoCreditWalletStore } from "./credit-wallet-store.dynamodb.js";

describeCreditLedgerContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const wallets = createDynamoCreditWalletStore(handle);
    return {
      store: createDynamoCreditLedgerStore(handle),
      newUser: async () => `user${randomUUID().replaceAll("-", "")}`,
      newOrganization: async () => `org${randomUUID().replaceAll("-", "")}`,
      balance: async (organizationId) => (await wallets.get(organizationId))?.balanceMicros ?? 0,
      reserveLotLimit: DYNAMO_CREDIT_RESERVE_LOT_LIMIT,
    };
  },
  Boolean(dynamoTestEndpoint),
);
