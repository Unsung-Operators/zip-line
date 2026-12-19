import type { Dal, SpaceDirectoryStore } from "@rakazo/dal";
import { describe, expect, it, vi } from "vitest";
import { directoryMembership } from "./request-session.js";
import { authStores, spaceDirectory } from "./workspaces.js";

function directory(over: Partial<SpaceDirectoryStore> = {}): SpaceDirectoryStore {
  return {
    hasMembership: vi.fn(async () => false),
    open: vi.fn(async () => undefined),
    provisionPersonal: vi.fn(async ({ spaceId }) => ({ spaceId })),
    ...over,
  };
}

function dal(backend: "postgres" | "dynamodb", store: SpaceDirectoryStore): Dal {
  return { backend, store: () => store, locks: undefined } as unknown as Dal;
}

describe("spaceDirectory", () => {
  it("is off unless the flag and the DynamoDB backend are both set", () => {
    const store = directory();
    expect(spaceDirectory(dal("dynamodb", store), {})).toBeUndefined();
    expect(
      spaceDirectory(dal("dynamodb", store), { SPACE_DIRECTORY_MODE: "legacy" }),
    ).toBeUndefined();
    expect(spaceDirectory(dal("postgres", store), { SPACE_DIRECTORY_MODE: "dal" })).toBeUndefined();
    expect(spaceDirectory(dal("dynamodb", store), { SPACE_DIRECTORY_MODE: "dal" })).toBe(store);
  });

  it("gives the sign-in library no workspaces by default", () => {
    expect(authStores(dal("dynamodb", directory()), {}).workspaces).toBeUndefined();
  });

  it("provisions a personal space through the directory", async () => {
    const store = directory();
    const { workspaces } = authStores(dal("dynamodb", store), { SPACE_DIRECTORY_MODE: "dal" });
    expect(await workspaces?.hasWorkspace("user1")).toBe(false);
    await workspaces?.provision({ id: "user1" });
    expect(store.provisionPersonal).toHaveBeenCalledWith(
      expect.objectContaining({ userId: "user1", name: "Personal", slug: "user-user1" }),
    );
  });
});

describe("directoryMembership", () => {
  const user = { id: "u1", email: "u1@example.com" };

  it("opens the named space", async () => {
    const open = vi.fn(async () => ({ spaceId: "s1", paused: true }));
    const result = await directoryMembership(directory({ open }), user, "s1", { id: "sess" });
    expect(open).toHaveBeenCalledWith({ userId: "u1", spaceId: "s1" });
    expect(result).toEqual({
      actor: { userId: "u1", spaceId: "s1", email: user.email, isDeploymentOwner: false },
      spacePaused: true,
    });
  });

  it("opens inside the organization the session is pinned to, else any", async () => {
    const open = vi.fn(async (input: { organizationId?: string | null }) =>
      input.organizationId ? undefined : { spaceId: "s2", paused: false },
    );
    const result = await directoryMembership(directory({ open }), user, null, {
      id: "sess",
      activeOrganizationId: "org1",
    });
    expect(open).toHaveBeenNthCalledWith(1, { userId: "u1", organizationId: "org1" });
    expect(open).toHaveBeenNthCalledWith(2, { userId: "u1", spaceId: null });
    expect(result.actor.spaceId).toBe("s2");
  });

  it("refuses a user with no space", async () => {
    await expect(directoryMembership(directory(), user, null, { id: "sess" })).rejects.toThrow(
      "No personal space",
    );
  });
});
