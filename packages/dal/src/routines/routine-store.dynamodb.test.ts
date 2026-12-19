import { randomUUID } from "node:crypto";
import { describeRoutineContract } from "../contract/routine-contract.js";
import { createTestHandle, dynamoTestEndpoint } from "../dynamodb/test-support.js";
import { createDynamoRunLeaseStore } from "../runs/run-lease-store.dynamodb.js";
import { createDynamoRoutineStore } from "./routine-store.dynamodb.js";

describeRoutineContract(
  "dynamodb",
  async () => {
    const handle = await createTestHandle();
    const id = () => randomUUID().replaceAll("-", "");
    const paused = new Set<string>();
    const runLeases = createDynamoRunLeaseStore(handle);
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
        spacesOf: async (user) => [...(spaces.get(user) ?? [])],
      }),
      // Runs go through the run lease store, which keeps the routine's run counters.
      startRun: async ({ spaceId: space, routineId, status }) => {
        const run = {
          spaceId: space,
          runId: `run${id()}`,
          botId: "bot",
          threadId: "thread",
          taskId: "task",
          userId,
          trigger: "routine",
          routineId,
        };
        await runLeases.create(run);
        if (status === "queued") return;
        const holder = { workerId: "worker", fence: 0 };
        const claimed = await runLeases.claim(run, {
          workerId: "worker",
          now: new Date(),
          leaseMs: 60_000,
        });
        holder.fence = claimed?.fence ?? 0;
        await runLeases.start(run, holder);
        if (status === "completed" || status === "failed") {
          await runLeases.release(run, holder, { status });
        }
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
