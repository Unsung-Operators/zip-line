import { SchedulerClient } from "@aws-sdk/client-scheduler";
import { createEventBridgeWakeScheduler } from "./eventbridge-scheduler.js";
import { createMemoryWakeScheduler } from "./memory-scheduler.js";
import type { WakeEnvelope, WakeScheduler } from "./types.js";

type Env = Record<string, string | undefined>;

/**
 * Builds the wake scheduler from env. `WAKE_SCHEDULER` is `none` (default: today's behaviour, no
 * external timers), `memory` or `aws`. The aws driver reads WAKE_SCHEDULER_TARGET_ARN,
 * WAKE_SCHEDULER_ROLE_ARN, WAKE_SCHEDULER_GROUP and WAKE_SCHEDULER_PREFIX.
 */
export function createWakeSchedulerFromEnv(
  env: Env = process.env,
  fire: (envelope: WakeEnvelope) => Promise<void> | void = () => {},
): WakeScheduler | undefined {
  const driver = (env.WAKE_SCHEDULER ?? "none").trim().toLowerCase();
  if (driver === "none") return undefined;
  if (driver === "memory") return createMemoryWakeScheduler(fire);
  if (driver !== "aws")
    throw new Error(`Unknown WAKE_SCHEDULER "${env.WAKE_SCHEDULER}". Use none, memory or aws.`);
  const targetArn = env.WAKE_SCHEDULER_TARGET_ARN;
  const roleArn = env.WAKE_SCHEDULER_ROLE_ARN;
  if (!targetArn || !roleArn)
    throw new Error(
      "WAKE_SCHEDULER=aws needs WAKE_SCHEDULER_TARGET_ARN and WAKE_SCHEDULER_ROLE_ARN.",
    );
  return createEventBridgeWakeScheduler({
    client: new SchedulerClient({}),
    targetArn,
    roleArn,
    groupName: env.WAKE_SCHEDULER_GROUP,
    namePrefix: env.WAKE_SCHEDULER_PREFIX,
  });
}
