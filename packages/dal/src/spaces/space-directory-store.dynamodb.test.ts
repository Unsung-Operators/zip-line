import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoSpaceDirectoryStore } from "./space-directory-store.dynamodb.js";
import { createDynamoSpaceStateStore } from "./space-state-store.dynamodb.js";

const id = () => randomUUID().replaceAll("-", "");

describe.skipIf(!dynamoTestEndpoint)("dynamodb SpaceDirectoryStore", () => {
  async function setup() {
    const handle = await createTestHandle();
    return {
      directory: createDynamoSpaceDirectoryStore(handle),
      state: createDynamoSpaceStateStore(handle),
    };
  }

  it("provisions a personal Space the user then opens", async () => {
    const { directory } = await setup();
    const userId = `user${id()}`;
    const spaceId = id();
    expect(await directory.hasMembership(userId)).toBe(false);
    expect(await directory.open({ userId })).toBeUndefined();
    const provisioned = await directory.provisionPersonal({
      userId,
      spaceId,
      name: "Personal",
      slug: `user-${userId}`,
    });
    expect(provisioned).toEqual({ spaceId });
    expect(await directory.hasMembership(userId)).toBe(true);
    expect(await directory.open({ userId })).toEqual({ spaceId, paused: false });
    expect(await directory.open({ userId, spaceId })).toEqual({ spaceId, paused: false });
    expect(await directory.open({ userId, organizationId: spaceId })).toEqual({
      spaceId,
      paused: false,
    });
    expect(await directory.open({ userId, organizationId: "other" })).toBeUndefined();
    expect(await directory.open({ userId: `user${id()}`, spaceId })).toBeUndefined();
  });

  it("converges when provisioned twice with the same slug, keeping a pause", async () => {
    const { directory, state } = await setup();
    const userId = `user${id()}`;
    const slug = `user-${userId}`;
    const first = await directory.provisionPersonal({ userId, spaceId: id(), name: "P", slug });
    await state.setPaused(first.spaceId, true);
    const second = await directory.provisionPersonal({ userId, spaceId: id(), name: "P", slug });
    expect(second).toEqual(first);
    expect(await directory.open({ userId })).toEqual({ spaceId: first.spaceId, paused: true });
  });
});
