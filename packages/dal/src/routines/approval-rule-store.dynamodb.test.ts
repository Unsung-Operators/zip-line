import { randomUUID } from "node:crypto";
import { describeApprovalRuleContract } from "../contract/approval-rule-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoApprovalRuleStore } from "./approval-rule-store.dynamodb.js";

describeApprovalRuleContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    const spaceId = `space${id()}`;
    const userId = `user${id()}`;
    return {
      store: createDynamoApprovalRuleStore(handle),
      account: { kind: "account", userId },
      space: { kind: "space", spaceId, userId },
      otherMember: { kind: "space", spaceId, userId: `user${id()}` },
      otherSpace: { kind: "space", spaceId: `space${id()}`, userId },
    };
  },
  Boolean(dynamoTestEndpoint),
);
