import { randomUUID } from "node:crypto";
import type { SNSClient } from "@aws-sdk/client-sns";
import { CreateTopicCommand, PublishCommand, SubscribeCommand } from "@aws-sdk/client-sns";
import type { Message, SQSClient } from "@aws-sdk/client-sqs";
import {
  CreateQueueCommand,
  DeleteMessageCommand,
  GetQueueAttributesCommand,
  ReceiveMessageCommand,
  SetQueueAttributesCommand,
} from "@aws-sdk/client-sqs";
import type { Envelope, PayloadStore } from "./payload-store.js";
import type { Bus, BusAttributes, BusHandler, PublishOptions, SubscribeOptions } from "./types.js";
import { DEFAULT_MAX_RECEIVES } from "./types.js";

type AwsBusOptions = {
  sns: SNSClient;
  sqs: SQSClient;
  payloads: PayloadStore;
  /** Prefix for topic and queue names, e.g. "zipline-nonprod-". */
  namePrefix?: string;
  /** Topics whose messages need ordering: they are created as FIFO topics (`.fifo`). */
  fifoTopics?: string[];
  /** Create topics, queues and subscriptions on subscribe. Turn off when CDK owns them. */
  provision?: boolean;
  waitTimeSeconds?: number;
};

type Wire = Message & { MessageAttributes?: Record<string, { StringValue?: string }> };

/**
 * SNS and SQS names allow only letters, digits, hyphens and underscores (plus a `.fifo` suffix),
 * so a dotted topic such as `reconciler.tick` becomes `reconciler-tick`. CDK names its topics the same way.
 */
export function awsName(name: string): string {
  return name.replace(/[^0-9a-zA-Z_-]/g, "-");
}

export function createAwsBus(options: AwsBusOptions): Bus {
  const { sns, sqs, payloads } = options;
  const prefix = options.namePrefix ?? "";
  const fifoTopics = new Set(options.fifoTopics ?? []);
  const provision = options.provision ?? true;
  const topicArns = new Map<string, string>();
  const stops = new Set<() => Promise<void>>();

  const topicName = (topic: string) =>
    `${awsName(`${prefix}${topic}`)}${fifoTopics.has(topic) ? ".fifo" : ""}`;
  const queueName = (queue: string, fifo: boolean) =>
    `${awsName(`${prefix}${queue}`)}${fifo ? ".fifo" : ""}`;

  async function topicArn(topic: string): Promise<string> {
    const cached = topicArns.get(topic);
    if (cached) return cached;
    const fifo = fifoTopics.has(topic);
    const out = await sns.send(
      new CreateTopicCommand({
        Name: topicName(topic),
        Attributes: fifo ? { FifoTopic: "true", ContentBasedDeduplication: "false" } : undefined,
      }),
    );
    if (!out.TopicArn) throw new Error(`SNS did not return an ARN for topic ${topic}`);
    topicArns.set(topic, out.TopicArn);
    return out.TopicArn;
  }

  async function ensureQueue(name: string, fifo: boolean, maxReceives: number) {
    const fifoAttrs = fifo ? { FifoQueue: "true" } : {};
    const dlq = await sqs.send(
      new CreateQueueCommand({ QueueName: queueName(`${name}-dlq`, fifo), Attributes: fifoAttrs }),
    );
    const dlqArn = (
      await sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: dlq.QueueUrl, AttributeNames: ["QueueArn"] }),
      )
    ).Attributes?.QueueArn;
    const main = await sqs.send(
      new CreateQueueCommand({
        QueueName: queueName(name, fifo),
        Attributes: {
          ...fifoAttrs,
          RedrivePolicy: JSON.stringify({
            deadLetterTargetArn: dlqArn,
            maxReceiveCount: maxReceives,
          }),
        },
      }),
    );
    const arn = (
      await sqs.send(
        new GetQueueAttributesCommand({ QueueUrl: main.QueueUrl, AttributeNames: ["QueueArn"] }),
      )
    ).Attributes?.QueueArn;
    return { url: main.QueueUrl as string, arn: arn as string };
  }

  return {
    async publish<T>(
      topic: string,
      payload: T,
      attributes: BusAttributes = {},
      opts: PublishOptions = {},
    ) {
      const id = randomUUID();
      const fifo = fifoTopics.has(topic);
      const envelope = await payloads.pack({
        id,
        idempotencyKey: opts.idempotencyKey ?? id,
        groupId: opts.groupId,
        payload,
      });
      await sns.send(
        new PublishCommand({
          TopicArn: await topicArn(topic),
          Message: JSON.stringify(envelope),
          MessageAttributes: Object.fromEntries(
            Object.entries(attributes).map(([key, value]) => [
              key,
              { DataType: "String", StringValue: value },
            ]),
          ),
          ...(fifo
            ? {
                MessageGroupId: opts.groupId ?? topic,
                MessageDeduplicationId: envelope.idempotencyKey,
              }
            : {}),
        }),
      );
      return { id };
    },

    async subscribe<T>(queue: string, sub: SubscribeOptions, handler: BusHandler<T>) {
      const maxReceives = sub.maxReceives ?? DEFAULT_MAX_RECEIVES;
      const fifo = sub.fifo ?? fifoTopics.has(sub.topic);
      let url: string;
      if (provision) {
        const { url: queueUrl, arn } = await ensureQueue(queue, fifo, maxReceives);
        url = queueUrl;
        const topic = await topicArn(sub.topic);
        await sqs.send(
          new SetQueueAttributesCommand({
            QueueUrl: url,
            Attributes: {
              Policy: JSON.stringify({
                Version: "2012-10-17",
                Statement: [
                  {
                    Effect: "Allow",
                    Principal: { Service: "sns.amazonaws.com" },
                    Action: "sqs:SendMessage",
                    Resource: arn,
                    Condition: { ArnEquals: { "aws:SourceArn": topic } },
                  },
                ],
              }),
            },
          }),
        );
        await sns.send(
          new SubscribeCommand({
            TopicArn: topic,
            Protocol: "sqs",
            Endpoint: arn,
            Attributes: {
              RawMessageDelivery: "true",
              ...(sub.filter ? { FilterPolicy: JSON.stringify(sub.filter) } : {}),
            },
          }),
        );
      } else {
        url = (await sqs.send(new CreateQueueCommand({ QueueName: queueName(queue, fifo) })))
          .QueueUrl as string;
      }

      let running = true;
      const loop = (async () => {
        while (running) {
          let batch: Wire[] = [];
          try {
            batch =
              (
                await sqs.send(
                  new ReceiveMessageCommand({
                    QueueUrl: url,
                    MaxNumberOfMessages: 10,
                    WaitTimeSeconds: options.waitTimeSeconds ?? 20,
                    MessageAttributeNames: ["All"],
                    MessageSystemAttributeNames: ["ApproximateReceiveCount"],
                  }),
                )
              ).Messages ?? [];
          } catch {
            await new Promise((resolve) => setTimeout(resolve, 1000));
            continue;
          }
          for (const raw of batch as Wire[]) {
            try {
              const envelope = JSON.parse(raw.Body ?? "{}") as Envelope;
              const attributes = Object.fromEntries(
                Object.entries(raw.MessageAttributes ?? {}).map(([k, v]) => [
                  k,
                  v.StringValue ?? "",
                ]),
              );
              await handler({
                id: envelope.id,
                topic: sub.topic,
                payload: (await payloads.unpack(envelope)) as T,
                attributes,
                idempotencyKey: envelope.idempotencyKey,
                groupId: envelope.groupId,
                receiveCount: Number(raw.Attributes?.ApproximateReceiveCount ?? 1),
              });
              await sqs.send(
                new DeleteMessageCommand({ QueueUrl: url, ReceiptHandle: raw.ReceiptHandle }),
              );
            } catch {
              // Not deleted: SQS redelivers after the visibility timeout and redrives to the DLQ.
            }
          }
        }
      })();
      const stop = async () => {
        running = false;
        stops.delete(stop);
        await loop;
      };
      stops.add(stop);
      return { stop };
    },

    async close() {
      await Promise.all([...stops].map((stop) => stop()));
    },
  };
}
