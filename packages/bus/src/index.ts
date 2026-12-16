import { S3Client } from "@aws-sdk/client-s3";
import { SNSClient } from "@aws-sdk/client-sns";
import { SQSClient } from "@aws-sdk/client-sqs";
import { createAwsBus } from "./aws-driver";
import { createMemoryBus } from "./memory-driver";
import { createS3PayloadStore } from "./payload-store";
import type { Bus } from "./types";

export * from "./aws-driver";
export * from "./filter";
export * from "./memory-driver";
export * from "./payload-store";
export * from "./types";

export type BusEnv = Record<string, string | undefined>;

/**
 * Builds the bus from env. `BUS_DRIVER` is `memory` (default) or `aws`.
 * The aws driver reads BUS_NAME_PREFIX, BUS_FIFO_TOPICS (comma list), BUS_PAYLOAD_BUCKET (required),
 * BUS_PROVISION (default true) and the standard AWS region/credential variables.
 */
export function createBusFromEnv(env: BusEnv = process.env): Bus {
  const driver = (env.BUS_DRIVER ?? "memory").trim().toLowerCase();
  if (driver === "memory") return createMemoryBus();
  if (driver !== "aws")
    throw new Error(`Unknown BUS_DRIVER "${env.BUS_DRIVER}". Use memory or aws.`);
  const bucket = env.BUS_PAYLOAD_BUCKET;
  if (!bucket) throw new Error("BUS_DRIVER=aws needs BUS_PAYLOAD_BUCKET for oversized payloads.");
  return createAwsBus({
    sns: new SNSClient({}),
    sqs: new SQSClient({}),
    payloads: createS3PayloadStore(new S3Client({}), bucket),
    namePrefix: env.BUS_NAME_PREFIX,
    fifoTopics: env.BUS_FIFO_TOPICS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    provision: !["0", "false", "off", "no"].includes((env.BUS_PROVISION ?? "true").toLowerCase()),
  });
}
