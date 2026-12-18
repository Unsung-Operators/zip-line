import type { S3Client } from "@aws-sdk/client-s3";
import type { SNSClient } from "@aws-sdk/client-sns";
import type { SQSClient } from "@aws-sdk/client-sqs";
import { describe, expect, it } from "vitest";
import { awsName, createAwsBus } from "./aws-driver.js";
import { createS3PayloadStore } from "./payload-store.js";

type Call = { name: string; input: Record<string, unknown> };

function fakeClient(
  calls: Call[],
  reply: (name: string, input: Record<string, unknown>) => unknown,
) {
  return {
    send: async (command: { constructor: { name: string }; input: Record<string, unknown> }) => {
      calls.push({ name: command.constructor.name, input: command.input });
      return reply(command.constructor.name, command.input);
    },
  };
}

describe("s3 payload store", () => {
  it("keeps small payloads inline and offloads large ones to S3", async () => {
    const calls: Call[] = [];
    const stored = new Map<string, string>();
    const s3 = {
      send: async (command: { constructor: { name: string }; input: Record<string, string> }) => {
        calls.push({ name: command.constructor.name, input: command.input });
        if (command.constructor.name === "PutObjectCommand")
          stored.set(command.input.Key as string, command.input.Body as string);
        return { Body: { transformToString: async () => stored.get(command.input.Key as string) } };
      },
    } as unknown as S3Client;
    const store = createS3PayloadStore(s3, "bkt", 100);
    const small = await store.pack({ id: "1", idempotencyKey: "1", payload: "hi" });
    expect(small.pointer).toBeUndefined();
    const big = await store.pack({ id: "2", idempotencyKey: "2", payload: "x".repeat(500) });
    expect(big.pointer?.bucket).toBe("bkt");
    expect(big.payload).toBeUndefined();
    expect(await store.unpack(big)).toBe("x".repeat(500));
  });
});

describe("aws bus", () => {
  const payloads = {
    pack: async (e: object) => e as never,
    unpack: async (e: { payload?: unknown }) => e.payload,
  };

  it("publishes envelope and string attributes; FIFO topics carry group and dedup ids", async () => {
    const calls: Call[] = [];
    const sns = fakeClient(calls, (name) =>
      name === "CreateTopicCommand" ? { TopicArn: "arn:t" } : {},
    ) as unknown as SNSClient;
    const bus = createAwsBus({
      sns,
      sqs: {} as SQSClient,
      payloads,
      namePrefix: "p-",
      fifoTopics: ["runs"],
    });
    await bus.publish("runs", { a: 1 }, { kind: "x" }, { groupId: "g", idempotencyKey: "k" });
    const create = calls.find((c) => c.name === "CreateTopicCommand");
    expect(create?.input.Name).toBe("p-runs.fifo");
    const publish = calls.find((c) => c.name === "PublishCommand");
    expect(publish?.input.MessageGroupId).toBe("g");
    expect(publish?.input.MessageDeduplicationId).toBe("k");
    expect(publish?.input.MessageAttributes).toEqual({
      kind: { DataType: "String", StringValue: "x" },
    });
    expect(JSON.parse(publish?.input.Message as string).payload).toEqual({ a: 1 });
  });

  it("names dotted topics and queues with hyphens, which SNS and SQS require", async () => {
    const calls: Call[] = [];
    const sns = fakeClient(calls, (name) =>
      name === "CreateTopicCommand" ? { TopicArn: "arn:t" } : {},
    ) as unknown as SNSClient;
    const bus = createAwsBus({ sns, sqs: {} as SQSClient, payloads, namePrefix: "zipline-qa-" });
    await bus.publish("reconciler.tick", {});
    expect(calls.find((c) => c.name === "CreateTopicCommand")?.input.Name).toBe(
      "zipline-qa-reconciler-tick",
    );
    expect(awsName("a.b:c")).toBe("a-b-c");
  });

  it("subscribes with a DLQ redrive policy and filter policy, then acks handled messages only", async () => {
    const calls: Call[] = [];
    let received = 0;
    const sqs = fakeClient(calls, (name, input) => {
      if (name === "CreateQueueCommand") return { QueueUrl: `url:${input.QueueName}` };
      if (name === "GetQueueAttributesCommand")
        return { Attributes: { QueueArn: `arn:${input.QueueUrl}` } };
      if (name === "ReceiveMessageCommand") {
        received += 1;
        if (received > 1) return new Promise(() => {});
        return {
          Messages: [
            {
              ReceiptHandle: "ok",
              Body: JSON.stringify({ id: "1", idempotencyKey: "i1", payload: "good" }),
              MessageAttributes: { kind: { StringValue: "a" } },
              Attributes: { ApproximateReceiveCount: "2" },
            },
            {
              ReceiptHandle: "bad",
              Body: JSON.stringify({ id: "2", idempotencyKey: "i2", payload: "bad" }),
            },
          ],
        };
      }
      return {};
    }) as unknown as SQSClient;
    const sns = fakeClient(calls, (name) =>
      name === "CreateTopicCommand" ? { TopicArn: "arn:t" } : {},
    ) as unknown as SNSClient;
    const bus = createAwsBus({ sns, sqs, payloads });
    const handled: unknown[] = [];
    await bus.subscribe(
      "work",
      { topic: "runs", filter: { kind: ["a"] }, maxReceives: 3 },
      async (m) => {
        if (m.payload === "bad") throw new Error("fail");
        handled.push([m.payload, m.attributes, m.receiveCount]);
      },
    );
    await new Promise((resolve) => setTimeout(resolve, 20));
    const main = calls.find((c) => c.name === "CreateQueueCommand" && c.input.QueueName === "work");
    expect(
      JSON.parse(
        (main?.input.Attributes as Record<string, string> | undefined)?.RedrivePolicy ?? "{}",
      ).maxReceiveCount,
    ).toBe(3);
    const subscribe = calls.find((c) => c.name === "SubscribeCommand");
    expect((subscribe?.input.Attributes as Record<string, string> | undefined)?.FilterPolicy).toBe(
      '{"kind":["a"]}',
    );
    expect(handled).toEqual([["good", { kind: "a" }, 2]]);
    const deletes = calls
      .filter((c) => c.name === "DeleteMessageCommand")
      .map((c) => c.input.ReceiptHandle);
    expect(deletes).toEqual(["ok"]);
  });
});
