import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoAuthAdapter } from "./auth-adapter.dynamodb.js";

describe.skipIf(!dynamoTestEndpoint)("auth adapter on DynamoDB", () => {
  async function adapter() {
    return createDynamoAuthAdapter(await createTestHandle())({});
  }
  const suffix = () => crypto.randomUUID().replaceAll("-", "");

  it("creates a user, finds it by email in any case and updates it", async () => {
    const auth = await adapter();
    const email = `ada${suffix()}@example.com`;
    const user = await auth.create({
      model: "user",
      data: { name: "Ada", email, emailVerified: false },
    });
    const found = await auth.findOne<{ id: string }>({
      model: "user",
      where: [{ field: "email", value: email.toUpperCase(), mode: "insensitive" }],
    });
    expect(found?.id).toBe(user.id);
    await auth.update({
      model: "user",
      where: [{ field: "id", value: user.id }],
      update: { name: "Ada L" },
    });
    expect(
      (
        await auth.findOne<{ name: string }>({
          model: "user",
          where: [{ field: "id", value: user.id }],
        })
      )?.name,
    ).toBe("Ada L");
  });

  it("looks a session up by token and removes it with its index", async () => {
    const auth = await adapter();
    const token = `tok${suffix()}`;
    const userId = `u${suffix()}`;
    await auth.create({
      model: "session",
      data: { userId, token, expiresAt: new Date(Date.now() + 60_000) },
    });
    expect(
      await auth.findMany({ model: "session", where: [{ field: "token", value: token }] }),
    ).toHaveLength(1);
    await auth.deleteMany({ model: "session", where: [{ field: "userId", value: userId }] });
    expect(
      await auth.findMany({ model: "session", where: [{ field: "token", value: token }] }),
    ).toHaveLength(0);
  });

  it("consumes a verification once", async () => {
    const auth = await adapter();
    const identifier = `v${suffix()}`;
    await auth.create({
      model: "verification",
      data: { identifier, value: "code", expiresAt: new Date(Date.now() + 60_000) },
    });
    const first = await auth.deleteMany({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
    const second = await auth.deleteMany({
      model: "verification",
      where: [{ field: "identifier", value: identifier }],
    });
    expect([first, second]).toEqual([1, 0]);
  });
});
