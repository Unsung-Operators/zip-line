import { randomUUID } from "node:crypto";
import { describeRoutineContract } from "../contract/routine-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";

describeRoutineContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    const paused = new Set<string>();
    const runs = new Map<string, Array<{ status: string; updatedAt: Date }>>();
    const spaces = new Map<string, Set<string>>();
    const spaceId = `space${id()}`;
    const otherSpaceId = `space${id()}`;
    const userId = `user${id()}`;
    const otherUserId = `user${id()}`;
    spaces.set(userId, new Set([spaceId]));
    spaces.set(otherUserId, new Set([otherSpaceId]));
    return {
      store: createDynamoRoutineStore(handle, {
        pausedSpaces: async (ids) => new Set(ids.filter((space) => paused.has(space))),
        runActivity: async (_space, routineId, guard) =>
          (runs.get(routineId) ?? []).some(
            (run) =>
              guard.statuses.includes(run.status) ||
              (guard.updatedAfter !== undefined && run.updatedAt > guard.updatedAfter),
          ),
        spacesOf: async (user) => [...(spaces.get(user) ?? [])],
      }),
      startRun: async ({ routineId, status }) => {
        runs.set(routineId, [...(runs.get(routineId) ?? []), { status, updatedAt: new Date() }]);
      },
      pauseSpace: async (space: string) => {
        paused.add(space);
      },
      spaceId,
      botId: `bot${id()}`,
      userId,
      otherSpaceId,
      otherBotId: `bot${id()}`,
      otherUserId,
    };
  },
  Boolean(dynamoTestEndpoint),
);
