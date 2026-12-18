import { randomUUID } from "node:crypto";
import { describeAuditForwardingContract } from "../contract/audit-forwarding-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoAuditForwardingStore } from "./audit-forwarding-store.dynamodb.js";

describeAuditForwardingContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    return { store: createDynamoAuditForwardingStore(handle, `test-${randomUUID()}`) };
  },
  Boolean(dynamoTestEndpoint),
);
