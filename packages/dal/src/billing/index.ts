import { registerStore } from "../registry.js";
import { createDynamoCreditLedgerStore } from "./credit-ledger-store.dynamodb.js";
import { CREDIT_LEDGER_STORE } from "./credit-ledger-store.js";
import { createPostgresCreditLedgerStore } from "./credit-ledger-store.postgres.js";
import { createDynamoCreditWalletStore } from "./credit-wallet-store.dynamodb.js";
import { CREDIT_WALLET_STORE } from "./credit-wallet-store.js";
import { createPostgresCreditWalletStore } from "./credit-wallet-store.postgres.js";

export { DYNAMO_CREDIT_RESERVE_LOT_LIMIT } from "./credit-ledger-store.dynamodb.js";
export * from "./credit-ledger-store.js";
export { createPostgresCreditLedgerStore } from "./credit-ledger-store.postgres.js";
export * from "./credit-wallet-store.js";
export { createPostgresCreditWalletStore } from "./credit-wallet-store.postgres.js";

registerStore(CREDIT_WALLET_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("CreditWalletStore on postgres needs the database client.");
    return createPostgresCreditWalletStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("CreditWalletStore on dynamodb needs the DynamoDB handle.");
    return createDynamoCreditWalletStore(dynamodb);
  },
});

registerStore(CREDIT_LEDGER_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("CreditLedgerStore on postgres needs the database client.");
    return createPostgresCreditLedgerStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("CreditLedgerStore on dynamodb needs the DynamoDB handle.");
    return createDynamoCreditLedgerStore(dynamodb);
  },
});
