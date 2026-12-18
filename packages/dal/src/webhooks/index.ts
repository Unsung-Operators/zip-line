import { registerStore } from "../registry.js";
import { createDynamoAuditForwardingStore } from "./audit-forwarding-store.dynamodb.js";
import { AUDIT_FORWARDING_STORE } from "./audit-forwarding-store.js";
import { createPostgresAuditForwardingStore } from "./audit-forwarding-store.postgres.js";

export * from "./audit-forwarding-store.js";
export { createPostgresAuditForwardingStore } from "./audit-forwarding-store.postgres.js";

registerStore(AUDIT_FORWARDING_STORE, {
  postgres: ({ postgres }) => {
    if (!postgres) throw new Error("AuditForwardingStore on postgres needs the database client.");
    return createPostgresAuditForwardingStore(postgres);
  },
  dynamodb: ({ dynamodb }) => {
    if (!dynamodb) throw new Error("AuditForwardingStore on dynamodb needs the DynamoDB handle.");
    return createDynamoAuditForwardingStore(dynamodb);
  },
});
