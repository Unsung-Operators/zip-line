import assert from "node:assert/strict";
import { test } from "node:test";
import { Template } from "aws-cdk-lib/assertions";
import { buildApp } from "../bin/zipline.js";

const FORBIDDEN = /^AWS::(EC2|RDS|EFS)::/;

function template(env: NodeJS.ProcessEnv = {}) {
  const { stack } = buildApp(env);
  return { stack, template: Template.fromStack(stack) };
}

test("stack defaults to the nonprod stage in the command-center account", () => {
  const { stack } = template();
  assert.equal(stack.stackName, "zipline-nonprod-serverless");
  assert.equal(stack.account, "840854325365");
  assert.equal(stack.region, "us-east-1");
});

test("no VPC, NAT, EC2, RDS or EFS resources", () => {
  const resources = template().template.toJSON().Resources as Record<string, { Type: string }>;
  for (const [id, r] of Object.entries(resources)) assert.doesNotMatch(r.Type, FORBIDDEN, id);
});

test("named resources carry the stage prefix", () => {
  const resources = template({ ZIPLINE_STAGE: "qa" }).template.toJSON().Resources as Record<
    string,
    { Type: string; Properties?: Record<string, unknown> }
  >;
  const nameKeys = [
    "FunctionName",
    "TableName",
    "TopicName",
    "QueueName",
    "RoleName",
    "BucketName",
    "Name",
  ];
  let checked = 0;
  for (const r of Object.values(resources)) {
    for (const key of nameKeys) {
      const value = r.Properties?.[key];
      if (typeof value === "string") {
        assert.match(value, /^zipline-qa-/, `${r.Type}.${key}`);
        checked++;
      }
    }
  }
  assert.ok(checked > 10);
});

test("bus fans out to filtered SQS queues with DLQs, and executors per size tier", () => {
  const { template: t } = template();
  t.resourceCountIs("AWS::SNS::Topic", 1);
  t.resourceCountIs("AWS::SQS::Queue", 8);
  t.resourceCountIs("AWS::SNS::Subscription", 4);
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-xlarge",
    MemorySize: 10240,
  });
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-small",
    MemorySize: 512,
  });
  t.resourceCountIs("AWS::DynamoDB::GlobalTable", 2);
  t.resourceCountIs("AWS::ApiGatewayV2::Api", 2);
  t.resourceCountIs("AWS::Scheduler::ScheduleGroup", 1);
  t.hasResourceProperties("AWS::Logs::LogGroup", { RetentionInDays: 14 });
});
