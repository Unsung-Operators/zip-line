import { registerStore } from "../registry.js";
import { createDynamoCreditWalletStore } from "./credit-wallet-store.dynamodb.js";
import { CREDIT_WALLET_STORE } from "./credit-wallet-store.js";
import { createPostgresCreditWalletStore } from "./credit-wallet-store.postgres.js";

export * from "./credit-ledger-store.js";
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
