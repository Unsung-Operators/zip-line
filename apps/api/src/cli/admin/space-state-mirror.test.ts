import { describe, expect, it, vi } from "vitest";

const setPaused = vi.fn(async () => {});
vi.mock("@rakazo/dal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@rakazo/dal")>()),
  createDalFromEnv: vi.fn(async () => ({ store: () => ({ setPaused }) })),
}));

import { createDalFromEnv } from "@rakazo/dal";
import { mirrorSpacePaused } from "./space-state-mirror.js";

const prisma = {} as never;

describe("mirrorSpacePaused", () => {
  it("does nothing unless the D6 flag is on with DB_BACKEND=dynamodb", async () => {
    await mirrorSpacePaused(prisma, "s1", true, {});
    await mirrorSpacePaused(prisma, "s1", true, { DAL_ROUTINES_APPROVALS: "on" });
    await mirrorSpacePaused(prisma, "s1", true, { DB_BACKEND: "dynamodb" });
    expect(createDalFromEnv).not.toHaveBeenCalled();
    expect(setPaused).not.toHaveBeenCalled();
  });

  it("writes the Space item on pause and on resume", async () => {
    const env = { DAL_ROUTINES_APPROVALS: "on", DB_BACKEND: "dynamodb" };
    await mirrorSpacePaused(prisma, "s1", true, env);
    await mirrorSpacePaused(prisma, "s1", false, env);
    expect(setPaused.mock.calls).toEqual([
      ["s1", true],
      ["s1", false],
    ]);
  });
});
