import { randomUUID } from "node:crypto";
import { describeSpaceMembershipContract } from "../contract/space-membership-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import {
  createDynamoSpaceMembershipStore,
  memberItemKeys,
} from "./space-membership-store.dynamodb.js";

describeSpaceMembershipContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const { PutCommand } = await import("@aws-sdk/lib-dynamodb");
    const id = () => randomUUID().replaceAll("-", "");
    const put = async (spaceId: string, userId: string, role: string) => {
      await handle.doc.send(
        new PutCommand({
          TableName: handle.table,
          Item: {
            ...memberItemKeys({ spaceId, userId }),
            entity: "SpaceMember",
            userId,
            role,
            v: 1,
          },
        }),
      );
    };
    const space = { spaceId: `space${id()}`, ownerId: `user${id()}`, ownerRole: "owner" };
    const other = { spaceId: `space${id()}`, ownerId: `user${id()}` };
    await put(space.spaceId, space.ownerId, "owner");
    await put(other.spaceId, other.ownerId, "owner");
    return {
      store: createDynamoSpaceMembershipStore(handle),
      space,
      other,
      stranger: `user${id()}`,
      missingSpaceId: `missing${id()}`,
      addMember: async (role) => {
        const userId = `user${id()}`;
        await put(space.spaceId, userId, role);
        return userId;
      },
    };
  },
  Boolean(dynamoTestEndpoint),
);
