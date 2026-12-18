import { createHash } from "node:crypto";
import type { SchedulerClient } from "@aws-sdk/client-scheduler";
import {
  CreateScheduleCommand,
  DeleteScheduleCommand,
  UpdateScheduleCommand,
} from "@aws-sdk/client-scheduler";
import type { WakeEnvelope, WakeScheduler, WakeTimer } from "./types.js";

type EventBridgeWakeOptions = {
  client: Pick<SchedulerClient, "send">;
  /** ARN of the function or queue a fired timer invokes. */
  targetArn: string;
  /** Role EventBridge Scheduler assumes to invoke the target. */
  roleArn: string;
  /** Schedule group owned by CDK; defaults to `default`. */
  groupName?: string;
  namePrefix?: string;
};

const MAX_NAME = 64;

/** Schedule names allow `[0-9a-zA-Z-_.]` up to 64 characters, so the key is hashed into one. */
export function wakeScheduleName(key: string, prefix = ""): string {
  const hash = createHash("sha256").update(key).digest("hex").slice(0, 24);
  const readable = key.replace(/[^0-9a-zA-Z_.-]/g, "-").slice(0, MAX_NAME - prefix.length - 25);
  return `${prefix}${readable}-${hash}`;
}

const isNotFound = (error: unknown) =>
  (error as { name?: string } | null)?.name === "ResourceNotFoundException";
const isConflict = (error: unknown) =>
  (error as { name?: string } | null)?.name === "ConflictException";

/** One-shot EventBridge Scheduler entries that delete themselves after they fire. */
export function createEventBridgeWakeScheduler(options: EventBridgeWakeOptions): WakeScheduler {
  const { client, targetArn, roleArn } = options;
  const groupName = options.groupName ?? "default";
  return {
    async schedule({ key, at, payload }: WakeTimer) {
      const envelope: WakeEnvelope = { key, dueAt: at.toISOString(), payload };
      const input = {
        Name: wakeScheduleName(key, options.namePrefix),
        GroupName: groupName,
        // `at()` takes UTC without a zone suffix and has one-second resolution.
        ScheduleExpression: `at(${at.toISOString().slice(0, 19)})`,
        ScheduleExpressionTimezone: "UTC",
        FlexibleTimeWindow: { Mode: "OFF" as const },
        ActionAfterCompletion: "DELETE" as const,
        Target: { Arn: targetArn, RoleArn: roleArn, Input: JSON.stringify(envelope) },
      };
      try {
        await client.send(new CreateScheduleCommand(input));
      } catch (error) {
        if (!isConflict(error)) throw error;
        await client.send(new UpdateScheduleCommand(input));
      }
    },
    async cancel(key) {
      try {
        await client.send(
          new DeleteScheduleCommand({
            Name: wakeScheduleName(key, options.namePrefix),
            GroupName: groupName,
          }),
        );
      } catch (error) {
        if (!isNotFound(error)) throw error;
      }
    },
    async close() {},
  };
}
