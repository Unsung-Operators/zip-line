import { describe, expect, it } from "vitest";
import { mirrorSpacePaused } from "./space-state-mirror.js";

const prisma = {} as never;

function recorder() {
  const calls: Array<[string, boolean]> = [];
  const open = async () => ({
    pausedSpaces: async () => new Set<string>(),
    setPaused: async (spaceId: string, paused: boolean) => {
      calls.push([spaceId, paused]);
    },
  });
  return { calls, open };
}

describe("mirrorSpacePaused", () => {
  it("does nothing unless the D6 flag is on with DB_BACKEND=dynamodb", async () => {
    const { calls, open } = recorder();
    await mirrorSpacePaused(prisma, "s1", true, {}, open);
    await mirrorSpacePaused(prisma, "s1", true, { DAL_ROUTINES_APPROVALS: "on" }, open);
    await mirrorSpacePaused(prisma, "s1", true, { DB_BACKEND: "dynamodb" }, open);
    expect(calls).toEqual([]);
  });

  it("writes the Space item on pause and on resume", async () => {
    const { calls, open } = recorder();
    const env = { DAL_ROUTINES_APPROVALS: "on", DB_BACKEND: "dynamodb" };
    await mirrorSpacePaused(prisma, "s1", true, env, open);
    await mirrorSpacePaused(prisma, "s1", false, env, open);
    expect(calls).toEqual([
      ["s1", true],
      ["s1", false],
    ]);
  });
});
