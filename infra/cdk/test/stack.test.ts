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
  t.resourceCountIs("AWS::SNS::Topic", 6);
  // Three shared queues and one per executor size, each with a dead-letter queue.
  t.resourceCountIs("AWS::SQS::Queue", 24);
  t.resourceCountIs("AWS::SNS::Subscription", 12);
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-10gb",
    MemorySize: 10240,
  });
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-512mb",
    MemorySize: 512,
  });
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-256mb",
    MemorySize: 256,
  });
  t.resourceCountIs("AWS::DynamoDB::GlobalTable", 2);
  t.resourceCountIs("AWS::ApiGatewayV2::Api", 2);
  t.resourceCountIs("AWS::Scheduler::ScheduleGroup", 2);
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

test("socket Lambda reads the grant secret and uses the main table, with the endpoint on publishers", () => {
  const { template: t } = template();
  t.resourceCountIs("AWS::SecretsManager::Secret", 1);
  t.hasResourceProperties("AWS::SecretsManager::Secret", {
    Name: "zipline-nonprod-realtime-ws-secret",
  });
  const functions = t.findResources("AWS::Lambda::Function", {
    Properties: { FunctionName: "zipline-nonprod-socket" },
  });
  const [socket] = Object.values(functions) as {
    Properties: { Environment: { Variables: Record<string, unknown> } };
  }[];
  const vars = socket?.Properties.Environment.Variables ?? {};
  assert.ok(vars.DYNAMODB_TABLE, "socket has the table name");
  assert.ok(vars.REALTIME_WS_SECRET_ARN, "socket has the grant secret ARN");
  assert.equal(
    JSON.stringify(vars).includes("SecretString"),
    false,
    "the secret value is not inlined",
  );
  for (const role of ["api", "worker"]) {
    const found = t.findResources("AWS::Lambda::Function", {
      Properties: { FunctionName: `zipline-nonprod-${role}` },
    });
    const [fn] = Object.values(found) as {
      Properties: { Environment: { Variables: Record<string, unknown> } };
    }[];
    assert.ok(
      fn?.Properties.Environment.Variables.REALTIME_WS_ENDPOINT,
      `${role} has the endpoint`,
    );
  }
});

test("the socket Lambda may read the secret and write the main table", () => {
  const { template: t } = template();
  const policies = JSON.stringify(t.findResources("AWS::IAM::Policy"));
  assert.match(policies, /secretsmanager:GetSecretValue/);
  assert.match(policies, /execute-api:ManageConnections/);
});

test("reconciler.tick runs on a rate schedule and sweep.hourly on an hourly rule", () => {
  const { template: t } = template();
  t.hasResourceProperties("AWS::Scheduler::Schedule", {
    Name: "zipline-nonprod-reconciler-tick",
    ScheduleExpression: "rate(5 minutes)",
    FlexibleTimeWindow: { Mode: "OFF" },
  });
  t.hasResourceProperties("AWS::Events::Rule", {
    Name: "zipline-nonprod-sweep-hourly",
    ScheduleExpression: "rate(1 hour)",
  });
  const topics = Object.values(t.findResources("AWS::SNS::Topic")).map(
    (r) => (r.Properties as { TopicName: string }).TopicName,
  );
  for (const topic of [
    "reconciler-tick",
    "sweep-hourly",
    "run-finished",
    "run-lease-expired",
    "job-enqueued",
  ]) {
    assert.ok(topics.includes(`zipline-nonprod-${topic}`), topic);
  }
});

test("ZIPLINE_RECONCILER_TICK_MINUTES sets the tick interval and rejects values outside 1-5", () => {
  template({ ZIPLINE_RECONCILER_TICK_MINUTES: "1" }).template.hasResourceProperties(
    "AWS::Scheduler::Schedule",
    { ScheduleExpression: "rate(1 minute)" },
  );
  assert.throws(() => template({ ZIPLINE_RECONCILER_TICK_MINUTES: "9" }), /1 to 5/);
});

test("the HTTP API has no CORS unless ZIPLINE_CORS_ORIGINS is set", () => {
  const none = template().template;
  assert.equal(
    Object.values(none.findResources("AWS::ApiGatewayV2::Api")).some(
      (r) => (r.Properties as Record<string, unknown>).CorsConfiguration !== undefined,
    ),
    false,
  );
  const withCors = template({ ZIPLINE_CORS_ORIGINS: "https://app.example.com" }).template;
  withCors.hasResourceProperties("AWS::ApiGatewayV2::Api", {
    CorsConfiguration: { AllowCredentials: true, AllowOrigins: ["https://app.example.com"] },
  });
});

test("ZIPLINE_RUN_SIZES sets the executor tiers and the default must be one of them", () => {
  const { template: t } = template({ ZIPLINE_RUN_SIZES: "512mb=512,2gb=2048" });
  t.resourceCountIs("AWS::SQS::Queue", 10);
  t.hasResourceProperties("AWS::Lambda::Function", {
    FunctionName: "zipline-nonprod-executor-2gb",
    MemorySize: 2048,
  });
  assert.throws(() => template({ ZIPLINE_RUN_SIZES: "2gb=2048" }), /ZIPLINE_RUN_SIZE_DEFAULT/);
  assert.throws(() => template({ ZIPLINE_RUN_SIZES: "big=99999" }), /ZIPLINE_RUN_SIZES/);
});

test("RUN_EXECUTOR=lambda is set on the functions only with ZIPLINE_RUN_EXECUTOR=lambda", () => {
  const envOf = (t: Template) =>
    JSON.stringify(Object.values(t.findResources("AWS::Lambda::Function")));
  assert.ok(!envOf(template().template).includes("RUN_EXECUTOR"));
  const on = envOf(template({ ZIPLINE_RUN_EXECUTOR: "lambda" }).template);
  assert.ok(on.includes('"RUN_EXECUTOR":"lambda"'));
  assert.ok(on.includes('"LAMBDA_RUN_SIZE_DEFAULT":"512mb"'));
  assert.throws(() => template({ ZIPLINE_RUN_EXECUTOR: "ec2" }), /ZIPLINE_RUN_EXECUTOR/);
});

test("the API and executors read DATABASE_URL and other secrets from ZIPLINE_ENV_SECRET_ARN, which is not in the template", () => {
  const arn = "arn:aws:secretsmanager:us-east-1:840854325365:secret:zipline-nonprod-env-AbCdEf";
  const functions = (t: Template) =>
    t.findResources("AWS::Lambda::Function") as Record<
      string,
      { Properties: { FunctionName: string; Environment?: { Variables: Record<string, unknown> } } }
    >;
  const off = functions(template().template);
  for (const f of Object.values(off))
    assert.equal(f.Properties.Environment?.Variables.ZIPLINE_ENV_SECRET_ARN, undefined);

  const { template: on } = template({
    ZIPLINE_ENV_SECRET_ARN: arn,
    ZIPLINE_RUN_EXECUTOR: "lambda",
    ZIPLINE_RUN_CONTINUE_AT: "0.7",
    ZIPLINE_DB_POOL_MAX: "3",
  });
  const byName = Object.values(functions(on));
  for (const role of ["api", "executor-512mb", "executor-10gb"]) {
    const vars = byName.find((f) => f.Properties.FunctionName === `zipline-nonprod-${role}`)
      ?.Properties.Environment?.Variables;
    assert.ok(vars, role);
    assert.equal(vars.ZIPLINE_ENV_SECRET_ARN, arn);
    assert.equal(vars.NODE_ENV, "production");
    assert.equal(vars.DB_POOL_MAX, "3");
    assert.equal(vars.REALTIME_DRIVER, "websocket");
    assert.equal(vars.BUS_DRIVER, "aws");
    assert.ok(vars.REALTIME_WS_SECRET_ARN);
    assert.ok(!JSON.stringify(vars).includes("postgres://"));
  }
  const exec = byName.find((f) => f.Properties.FunctionName === "zipline-nonprod-executor-512mb")
    ?.Properties.Environment?.Variables;
  assert.equal(exec?.RUN_FUNCTION_TIMEOUT_MS, "900000");
  assert.equal(exec?.RUN_CONTINUE_AT, "0.7");
  const policies = JSON.stringify(on.findResources("AWS::IAM::Policy"));
  assert.ok(policies.includes(arn));
  assert.throws(() => template({ ZIPLINE_ENV_SECRET_ARN: "not-an-arn" }), /ZIPLINE_ENV_SECRET_ARN/);
  assert.throws(() => template({ ZIPLINE_DB_POOL_MAX: "0" }), /ZIPLINE_DB_POOL_MAX/);
});

test("ZIPLINE_CHAT_STORE=dynamodb points the API and executors at the table, with no Postgres settings", () => {
  const arn = "arn:aws:secretsmanager:us-east-1:840854325365:secret:zipline-nonprod-env-AbCdEf";
  const varsOf = (env: Record<string, string>, role: string) => {
    const fns = Object.values(template(env).template.findResources("AWS::Lambda::Function")) as {
      Properties: { FunctionName: string; Environment?: { Variables: Record<string, string> } };
    }[];
    return fns.find((f) => f.Properties.FunctionName === `zipline-nonprod-${role}`)?.Properties
      .Environment?.Variables;
  };
  const off = varsOf({ ZIPLINE_ENV_SECRET_ARN: arn }, "api");
  assert.equal(off?.CHAT_STORE_MODE, undefined);
  assert.equal(off?.DB_POOL_MAX, "2");
  for (const role of ["api", "executor-512mb"]) {
    const vars = varsOf({ ZIPLINE_ENV_SECRET_ARN: arn, ZIPLINE_CHAT_STORE: "dynamodb" }, role);
    assert.equal(vars?.DB_BACKEND, "dynamodb", role);
    assert.equal(vars?.CHAT_STORE_MODE, "dal", role);
    assert.equal(vars?.AUTH_STORE_MODE, "dal", role);
    assert.equal(vars?.SPACE_DIRECTORY_MODE, "dal", role);
    assert.equal(vars?.RUN_EXECUTOR, "lambda", role);
    assert.ok(vars?.DYNAMODB_TABLE, role);
    assert.equal(vars?.DB_POOL_MAX, undefined, role);
    assert.ok(!JSON.stringify(vars).includes("DATABASE_URL"), role);
  }
  assert.throws(() => template({ ZIPLINE_CHAT_STORE: "dynamodb" }), /ZIPLINE_ENV_SECRET_ARN/);
  assert.throws(() => template({ ZIPLINE_CHAT_STORE: "mongo" }), /ZIPLINE_CHAT_STORE/);
});

test("ZIPLINE_WORKER=dynamodb deploys the worker on the table with a reconcile queue", () => {
  const arn = "arn:aws:secretsmanager:us-east-1:840854325365:secret:zipline-nonprod-env-AbCdEf";
  const on = { ZIPLINE_ENV_SECRET_ARN: arn, ZIPLINE_CHAT_STORE: "dynamodb" };
  const workerVars = (env: Record<string, string>) => {
    const fns = Object.values(template(env).template.findResources("AWS::Lambda::Function")) as {
      Properties: { FunctionName: string; Environment?: { Variables: Record<string, string> } };
    }[];
    return fns.find((f) => f.Properties.FunctionName === "zipline-nonprod-worker")?.Properties
      .Environment?.Variables;
  };
  // Off by default: the placeholder keeps its three queues and has no data store settings.
  const off = template(on).template;
  off.resourceCountIs("AWS::SQS::Queue", 24);
  assert.equal(workerVars(on)?.DB_BACKEND, undefined);

  const env = { ...on, ZIPLINE_WORKER: "dynamodb" };
  const { template: t } = template(env);
  // The reconcile queue and its dead-letter queue.
  t.resourceCountIs("AWS::SQS::Queue", 26);
  t.hasResourceProperties("AWS::SQS::Queue", { QueueName: "zipline-nonprod-reconcile" });
  // The tick and the three run and job triggers all feed it.
  t.resourceCountIs("AWS::SNS::Subscription", 16);
  const vars = workerVars(env);
  assert.equal(vars?.DB_BACKEND, "dynamodb");
  assert.ok(vars?.DYNAMODB_TABLE);
  assert.equal(vars?.ZIPLINE_ENV_SECRET_ARN, arn);
  assert.equal(vars?.WAKE_SCHEDULER, "aws");
  assert.ok(vars?.WAKE_SCHEDULER_TARGET_ARN);
  assert.ok(!JSON.stringify(vars).includes("DATABASE_URL"));
  assert.throws(() => template({ ZIPLINE_WORKER: "dynamodb" }), /ZIPLINE_CHAT_STORE/);
  assert.throws(() => template({ ...on, ZIPLINE_WORKER: "mongo" }), /ZIPLINE_WORKER/);
});

test("deploy.env supplies settings that the environment may override, and blanks are unset", async () => {
  const { readDeployEnv } = await import("../bin/zipline.js");
  const { mkdtempSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const file = join(mkdtempSync(join(tmpdir(), "zl-")), "deploy.env");
  writeFileSync(
    file,
    "# c\nZIPLINE_RUN_EXECUTOR=lambda\nZIPLINE_DB_POOL_MAX=\nZIPLINE_STAGE = qa\n",
  );
  const merged = readDeployEnv(
    { ZIPLINE_STAGE: "prod", ZIPLINE_CORS_ORIGINS: "" },
    new URL(`file://${file}`),
  );
  assert.equal(merged.ZIPLINE_RUN_EXECUTOR, "lambda");
  assert.equal(merged.ZIPLINE_STAGE, "prod");
  assert.equal(merged.ZIPLINE_DB_POOL_MAX, undefined);
  assert.equal(merged.ZIPLINE_CORS_ORIGINS, undefined);
});
