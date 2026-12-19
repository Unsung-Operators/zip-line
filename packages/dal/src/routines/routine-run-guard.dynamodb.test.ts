import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRunLeaseStore } from "../runs/run-lease-store.dynamodb.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";

const id = () => randomUUID().replaceAll("-", "");
const guard = { statuses: ["queued", "leased", "running"] };

describe.skipIf(!dynamoTestEndpoint)("routine run guard on DynamoDB (D6)", () => {
  async function setup() {
    const handle = await createTestHandle();
    const routines = createDynamoRoutineStore(handle, {
      pausedSpaces: async () => new Set(),
      spacesOf: async () => [],
    });
    const runs = createDynamoRunLeaseStore(handle);
    const spaceId = `space${id()}`;
    const routine = await routines.create({
      spaceId,
      botId: "bot",
      userId: "user",
      name: "r",
      prompt: "p",
      active: true,
      endsAt: new Date("2001-01-01T00:00:00.000Z"),
    });
    const run = () => ({
      spaceId,
      runId: `run${id()}`,
      botId: "bot",
      threadId: "thread",
      taskId: "task",
      userId: "user",
      trigger: "routine",
      routineId: routine.id,
    });
    return { routines, runs, spaceId, routine, run };
  }

  it("is not missing a run loader", async () => {
    const { routines } = await setup();
    expect(routines.missingLoaders).toEqual([]);
  });

  it("refuses to delete while a run is queued or running, and allows it once cancelled", async () => {
    const { routines, runs, spaceId, routine, run } = await setup();
    const first = run();
    await runs.create(first);
    await expect(
      routines.removeIf(spaceId, routine.id, { noRunActivity: guard }),
    ).resolves.toBeUndefined();
    const claimed = await runs.claim(first, { workerId: "w", now: new Date(), leaseMs: 60_000 });
    expect(claimed).toBeDefined();
    await expect(
      routines.removeIf(spaceId, routine.id, { noRunActivity: guard }),
    ).resolves.toBeUndefined();
    await expect(runs.cancel(first)).resolves.toBe(true);
    const removed = await routines.removeIf(spaceId, routine.id, { noRunActivity: guard });
    expect(removed?.id).toBe(routine.id);
  });

  it("keeps the run counters across a routine write", async () => {
    const { routines, runs, spaceId, routine, run } = await setup();
    await runs.create(run());
    await routines.update(spaceId, routine.id, { name: "renamed" });
    await expect(
      routines.removeIf(spaceId, routine.id, { noRunActivity: guard }),
    ).resolves.toBeUndefined();
  });

  it("lists ended routines without a busy run only when asked for quiet ones", async () => {
    const { routines, runs, routine, run } = await setup();
    await runs.create(run());
    const quiet = { statuses: guard.statuses };
    const loud = await routines.listEnded({ limit: 1000 });
    const calm = await routines.listEnded({ limit: 1000, quiet });
    expect(loud.map((r) => r.id)).toContain(routine.id);
    expect(calm.map((r) => r.id)).not.toContain(routine.id);
  });
});
