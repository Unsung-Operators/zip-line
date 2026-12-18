import { SNSClient } from "@aws-sdk/client-sns";
import { SQSClient } from "@aws-sdk/client-sqs";
import { createAwsBus } from "./aws-driver.js";
import { createMemoryBus } from "./memory-driver.js";
import type { S3Like } from "./payload-store.js";
import { createS3PayloadStore } from "./payload-store.js";
import type { Bus } from "./types.js";

export * from "./aws-driver.js";
export * from "./filter.js";
export * from "./memory-driver.js";
export * from "./payload-store.js";
export * from "./schedule/eventbridge-scheduler.js";
export * from "./schedule/index.js";
export * from "./schedule/memory-scheduler.js";
export * from "./schedule/types.js";
export * from "./schedule/wake-latency.js";
export * from "./types.js";

type BusEnv = Record<string, string | undefined>;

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
    payloads: createS3PayloadStore(lazyS3(), bucket),
    namePrefix: env.BUS_NAME_PREFIX,
    fifoTopics: env.BUS_FIFO_TOPICS?.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    provision: !["0", "false", "off", "no"].includes((env.BUS_PROVISION ?? "true").toLowerCase()),
  });
}

/** Loads the optional S3 SDK only when an oversized payload needs it. */
function lazyS3(): S3Like {
  let client: Promise<S3Like> | undefined;
  return {
    async send(command) {
      client ??= import("@aws-sdk/client-s3").then(({ S3Client }) => new S3Client({}) as S3Like);
      return (await client).send(command);
    },
  };
}
