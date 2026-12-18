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

test("web on S3 + CloudFront is off by default (docker hosting stays)", () => {
  const { template: t } = template();
  t.resourceCountIs("AWS::CloudFront::Distribution", 0);
});

test("ZIPLINE_WEB_HOSTING=s3 adds a private bucket behind CloudFront with OAC and SPA fallback", () => {
  const { template: t } = template({ ZIPLINE_WEB_HOSTING: "s3" });
  t.hasResourceProperties("AWS::S3::Bucket", {
    BucketName: "zipline-nonprod-web-840854325365",
    PublicAccessBlockConfiguration: {
      BlockPublicAcls: true,
      BlockPublicPolicy: true,
      IgnorePublicAcls: true,
      RestrictPublicBuckets: true,
    },
  });
  t.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
  t.resourceCountIs("AWS::CloudFront::Function", 1);
  const dist = Object.values(t.findResources("AWS::CloudFront::Distribution"))[0] as {
    Properties: {
      DistributionConfig: { CacheBehaviors: { PathPattern: string }[]; DefaultRootObject: string };
    };
  };
  const paths = dist.Properties.DistributionConfig.CacheBehaviors.map((b) => b.PathPattern).sort();
  assert.deepEqual(paths, ["/.well-known/*", "/api/*", "/rpc/*"]);
  assert.equal(dist.Properties.DistributionConfig.DefaultRootObject, "index.html");
});

test("ZIPLINE_WEB_HOSTING rejects unknown values", () => {
  assert.throws(() => buildApp({ ZIPLINE_WEB_HOSTING: "ftp" }), /docker or s3/);
});

test("socket API routes $connect, $disconnect and $default to the socket Lambda", () => {
  const { template: t } = template();
  const routes = Object.values(t.findResources("AWS::ApiGatewayV2::Route")).map(
    (r) => (r as { Properties: { RouteKey: string } }).Properties.RouteKey,
  );
  for (const key of ["$connect", "$disconnect", "$default"]) assert.ok(routes.includes(key), key);
});

test("socket Lambda gets the realtime settings, with the ticket secret as a dynamic reference", () => {
  const { template: t } = template();
  const fns = Object.values(t.findResources("AWS::Lambda::Function")) as {
    Properties: { FunctionName?: string; Environment?: { Variables: Record<string, unknown> } };
  }[];
  const socket = fns.find((f) => f.Properties.FunctionName === "zipline-nonprod-socket");
  const vars = socket?.Properties.Environment?.Variables ?? {};
  assert.ok(vars.DYNAMODB_TABLE);
  assert.ok(vars.REALTIME_WS_ENDPOINT);
  assert.match(JSON.stringify(vars.REALTIME_TICKET_SECRET), /resolve:secretsmanager/);
  t.hasResourceProperties("AWS::SecretsManager::Secret", {
    Name: "zipline-nonprod-realtime-ticket",
  });
  // Only the socket Lambda needs the ticket secret.
  for (const f of fns) {
    if (f !== socket)
      assert.equal(f.Properties.Environment?.Variables.REALTIME_TICKET_SECRET, undefined);
  }
});

test("socket Lambda may manage connections and write the main table", () => {
  const { template: t } = template();
  const policies = JSON.stringify(t.findResources("AWS::IAM::Policy"));
  assert.match(policies, /execute-api:ManageConnections/);
  assert.match(policies, /dynamodb:PutItem/);
});

test("ZIPLINE_SOCKET_CODE_DIR swaps the placeholder for a bundled asset", () => {
  const { template: t } = template({ ZIPLINE_SOCKET_CODE_DIR: "test" });
  const fns = Object.values(t.findResources("AWS::Lambda::Function")) as {
    Properties: { FunctionName?: string; Code: { ZipFile?: string; S3Key?: string } };
  }[];
  const socket = fns.find((f) => f.Properties.FunctionName === "zipline-nonprod-socket");
  assert.equal(socket?.Properties.Code.ZipFile, undefined);
  assert.ok(socket?.Properties.Code.S3Key);
  const api = fns.find((f) => f.Properties.FunctionName === "zipline-nonprod-api");
  assert.ok(api?.Properties.Code.ZipFile);
});
