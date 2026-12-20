import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { StackProps } from "aws-cdk-lib";
import {
  aws_apigatewayv2 as apigw,
  CfnOutput,
  Duration,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as eventTargets,
  aws_iam as iam,
  aws_apigatewayv2_integrations as integrations,
  aws_lambda as lambda,
  aws_logs as logs,
  RemovalPolicy,
  Stack,
  aws_s3 as s3,
  aws_scheduler as scheduler,
  aws_secretsmanager as secretsmanager,
  aws_sns as sns,
  aws_lambda_event_sources as sources,
  aws_sqs as sqs,
  aws_sns_subscriptions as subs,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import type { ZiplineConfig } from "./config.js";
import { prefix } from "./config.js";
import { PLACEHOLDER_HANDLER } from "./placeholder.js";
import { ZiplineWeb } from "./web.js";

/** Async message kinds; each SQS queue takes the kinds it owns via an SNS filter policy. */
export const QUEUES = {
  jobs: ["job"],
  wakeups: ["wakeup", "timer"],
  fanout: ["realtime"],
} as const;

export interface ZiplineServerlessStackProps extends StackProps {
  config: ZiplineConfig;
}

/**
 * The serverless Zip Line stack: no VPC, no NAT, pay-per-request everywhere so an idle
 * deployment costs about $0. Production (EC2/Docker) is a separate deployment and untouched.
 */
export class ZiplineServerlessStack extends Stack {
  readonly name: string;
  readonly httpApi: apigw.HttpApi;
  readonly webSocketStage: apigw.WebSocketStage;

  constructor(scope: Construct, id: string, props: ZiplineServerlessStackProps) {
    super(scope, id, props);
    const { config } = props;
    const name = prefix(config);
    this.name = name;
    const retention = config.logRetentionDays as logs.RetentionDays;

    // --- Storage -------------------------------------------------------------------------
    const table = new dynamodb.TableV2(this, "Main", {
      tableName: `${name}-main`,
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: "ttl",
      dynamoStream: dynamodb.StreamViewType.NEW_AND_OLD_IMAGES,
      globalSecondaryIndexes: [
        {
          indexName: "gsi1",
          partitionKey: { name: "gsi1pk", type: dynamodb.AttributeType.STRING },
          sortKey: { name: "gsi1sk", type: dynamodb.AttributeType.STRING },
        },
      ],
      removalPolicy: RemovalPolicy.RETAIN,
    });
    const connections = new dynamodb.TableV2(this, "Connections", {
      tableName: `${name}-ws-connections`,
      partitionKey: { name: "connectionId", type: dynamodb.AttributeType.STRING },
      billing: dynamodb.Billing.onDemand(),
      timeToLiveAttribute: "ttl",
      globalSecondaryIndexes: [
        {
          indexName: "byUser",
          partitionKey: { name: "userId", type: dynamodb.AttributeType.STRING },
        },
      ],
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const bucketDefaults: s3.BucketProps = {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.RETAIN,
    };
    const workspaceCache = new s3.Bucket(this, "WorkspaceCache", {
      ...bucketDefaults,
      bucketName: `${name}-workspace-cache-${config.account}`,
      lifecycleRules: [{ expiration: Duration.days(30) }],
    });
    const payloads = new s3.Bucket(this, "Payloads", {
      ...bucketDefaults,
      bucketName: `${name}-payloads-${config.account}`,
      lifecycleRules: [{ expiration: Duration.days(7) }],
    });

    // --- Bus: SNS topic fanned out to SQS queues, filtered by the `kind` attribute -------------
    const bus = new sns.Topic(this, "Bus", { topicName: `${name}-bus` });
    const queues = {} as Record<keyof typeof QUEUES, sqs.Queue>;
    for (const [key, kinds] of Object.entries(QUEUES) as [
      keyof typeof QUEUES,
      readonly string[],
    ][]) {
      const dlq = new sqs.Queue(this, `${key}Dlq`, {
        queueName: `${name}-${key}-dlq`,
        retentionPeriod: Duration.days(14),
        enforceSSL: true,
      });
      const queue = new sqs.Queue(this, `${key}Queue`, {
        queueName: `${name}-${key}`,
        visibilityTimeout: Duration.minutes(16),
        deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
        enforceSSL: true,
      });
      bus.addSubscription(
        new subs.SqsSubscription(queue, {
          rawMessageDelivery: true,
          filterPolicy: { kind: sns.SubscriptionFilter.stringFilter({ allowlist: [...kinds] }) },
        }),
      );
      queues[key] = queue;
    }

    // One queue per executor size: a run message carries a `size` attribute (S3, #14) and only the
    // queue of that tier takes it.
    const runQueues = {} as Record<string, sqs.Queue>;
    for (const { name: tier } of config.runSizes) {
      const dlq = new sqs.Queue(this, `Run${tier}Dlq`, {
        queueName: `${name}-run-${tier}-dlq`,
        retentionPeriod: Duration.days(14),
        enforceSSL: true,
      });
      const queue = new sqs.Queue(this, `Run${tier}Queue`, {
        queueName: `${name}-run-${tier}`,
        visibilityTimeout: Duration.minutes(16),
        deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
        enforceSSL: true,
      });
      bus.addSubscription(
        new subs.SqsSubscription(queue, {
          rawMessageDelivery: true,
          filterPolicy: {
            kind: sns.SubscriptionFilter.stringFilter({ allowlist: ["run.start", "run.continue"] }),
            size: sns.SubscriptionFilter.stringFilter({ allowlist: [tier] }),
          },
        }),
      );
      runQueues[tier] = queue;
    }

    // --- Lambdas (placeholders until #13/#14/#7 ship real code) -------------------------------
    const fn = (
      id: string,
      role: string,
      memorySize: number,
      timeout: Duration,
      code: lambda.Code = lambda.Code.fromInline(PLACEHOLDER_HANDLER),
    ) => {
      const functionName = `${name}-${role}`;
      const logGroup = new logs.LogGroup(this, `${id}Logs`, {
        logGroupName: `/aws/lambda/${functionName}`,
        retention,
        removalPolicy: RemovalPolicy.DESTROY,
      });
      return new lambda.Function(this, id, {
        functionName,
        runtime: lambda.Runtime.NODEJS_22_X,
        architecture: lambda.Architecture.ARM_64,
        handler: "index.handler",
        code,
        memorySize,
        timeout,
        logGroup,
        environment: {
          ZIPLINE_ROLE: role,
          ZIPLINE_STAGE: config.stage,
          ZIPLINE_TABLE: table.tableName,
          ZIPLINE_BUS_TOPIC_ARN: bus.topicArn,
          ZIPLINE_PAYLOAD_BUCKET: payloads.bucketName,
        },
      });
    };

    // The API Lambda runs the real app (S2, #13) when `scripts/build-api-lambda.mjs` has bundled
    // it (the `build` step in cdk.json); otherwise it keeps the placeholder handler.
    const apiBundle = fileURLToPath(new URL("../dist/api", import.meta.url));
    const apiCode = existsSync(`${apiBundle}/index.js`)
      ? lambda.Code.fromAsset(apiBundle)
      : undefined;
    const api = fn("Api", "api", 1024, Duration.seconds(29), apiCode);
    table.grantReadWriteData(api);
    bus.grantPublish(api);
    payloads.grantReadWrite(api);

    // The socket Lambda runs the real router (B3, #7) when `scripts/build-socket-lambda.mjs` has
    // bundled it (the `build` step in cdk.json); otherwise it keeps the placeholder handler.
    const socketBundle = fileURLToPath(new URL("../dist/socket", import.meta.url));
    const socketCode = existsSync(`${socketBundle}/index.js`)
      ? lambda.Code.fromAsset(socketBundle)
      : undefined;
    const socket = fn("Socket", "socket", 256, Duration.seconds(10), socketCode);
    // Signs and checks the connect and topic grants. The API holds the same value in
    // REALTIME_WS_SECRET; the Lambda reads it at cold start, so it is never in the template.
    const grantSecret = new secretsmanager.Secret(this, "RealtimeGrantSecret", {
      secretName: `${name}-realtime-ws-secret`,
      description: "HMAC key for WebSocket connect and topic grants (B3).",
      generateSecretString: { passwordLength: 48, excludePunctuation: true },
      removalPolicy: RemovalPolicy.DESTROY,
    });
    grantSecret.grantRead(socket);
    // Connection ids and the replay log live in the main table under SYS# keys.
    table.grantReadWriteData(socket);
    socket.addEnvironment("DYNAMODB_TABLE", table.tableName);
    socket.addEnvironment("REALTIME_WS_SECRET_ARN", grantSecret.secretArn);

    // The executor Lambdas run the real worker runtime (S3, #14) when
    // `scripts/build-executor-lambda.mjs` has bundled it; otherwise they keep the placeholder.
    const executorBundle = fileURLToPath(new URL("../dist/executor", import.meta.url));
    const executorCode = existsSync(`${executorBundle}/index.mjs`)
      ? lambda.Code.fromAsset(executorBundle)
      : undefined;
    const executors = {} as Record<string, lambda.Function>;
    for (const { name: tier, memoryMb } of config.runSizes) {
      const exec = fn(
        `Executor${tier}`,
        `executor-${tier}`,
        memoryMb,
        Duration.minutes(15),
        executorCode,
      );
      table.grantReadWriteData(exec);
      connections.grantReadData(exec);
      bus.grantPublish(exec);
      workspaceCache.grantReadWrite(exec);
      payloads.grantReadWrite(exec);
      exec.addEventSource(
        new sources.SqsEventSource(runQueues[tier] as sqs.Queue, {
          batchSize: 1,
          reportBatchItemFailures: true,
        }),
      );
      executors[tier] = exec;
    }

    // The worker runs the DynamoDB worker (routines, wakeups, reconciler) when ZIPLINE_WORKER=dynamodb
    // and `scripts/build-worker-lambda.mjs` has bundled it; otherwise it keeps the placeholder.
    const workerBundle = fileURLToPath(new URL("../dist/worker", import.meta.url));
    const workerCode =
      config.workerMode === "dynamodb" && existsSync(`${workerBundle}/index.mjs`)
        ? lambda.Code.fromAsset(workerBundle)
        : undefined;
    const worker = fn("Worker", "worker", 512, Duration.minutes(5), workerCode);
    table.grantReadWriteData(worker);
    bus.grantPublish(worker);
    for (const key of ["jobs", "wakeups", "fanout"] as const) {
      worker.addEventSource(
        new sources.SqsEventSource(queues[key], { batchSize: 10, reportBatchItemFailures: true }),
      );
    }
    connections.grantReadWriteData(worker);

    // The bus driver looks the topic up by name before publishing, so publishers may also create it.
    const addBusEnvironment = (f: lambda.Function) => {
      f.addEnvironment("BUS_DRIVER", "aws");
      f.addEnvironment("BUS_NAME_PREFIX", `${name}-`);
      f.addEnvironment("BUS_PROVISION", "false");
      f.addEnvironment("BUS_PAYLOAD_BUCKET", payloads.bucketName);
      f.addToRolePolicy(
        new iam.PolicyStatement({ actions: ["sns:CreateTopic"], resources: [bus.topicArn] }),
      );
    };

    // RUN_EXECUTOR=lambda (S3, #14): the API and worker publish due runs to the bus with the size
    // chosen for them, and the executor of that size runs them. Off by default.
    // The DynamoDB chat path hands every run to an executor, so it implies the Lambda executor.
    const lambdaExecutor = config.runExecutor === "lambda" || config.chatStore === "dynamodb";
    if (lambdaExecutor) {
      for (const f of [api, worker, ...Object.values(executors)]) {
        f.addEnvironment("RUN_EXECUTOR", "lambda");
        f.addEnvironment("LAMBDA_RUN_SIZES", config.runSizes.map((size) => size.name).join(","));
        f.addEnvironment("LAMBDA_RUN_SIZE_DEFAULT", config.defaultRunSize);
        addBusEnvironment(f);
      }
    }

    // The API and the executors read their secrets (DATABASE_URL, ENCRYPTION_KEY, provider keys) from
    // one Secrets Manager secret at cold start, so no secret is in the template or the function
    // configuration. The secret is created and filled outside the stack; see docs/deploy-s1-s4.md.
    // With it set the API and executors also run on the stack's bus, DynamoDB and WebSocket API.
    if (config.envSecretArn) {
      const envSecret = secretsmanager.Secret.fromSecretCompleteArn(
        this,
        "EnvSecret",
        config.envSecretArn,
      );
      for (const f of [api, ...Object.values(executors)]) {
        envSecret.grantRead(f);
        grantSecret.grantRead(f);
        f.addEnvironment("ZIPLINE_ENV_SECRET_ARN", config.envSecretArn);
        f.addEnvironment("REALTIME_WS_SECRET_ARN", grantSecret.secretArn);
        f.addEnvironment("REALTIME_DRIVER", "websocket");
        f.addEnvironment("DYNAMODB_TABLE", table.tableName);
        f.addEnvironment("NODE_ENV", "production");
        if (config.chatStore === "dynamodb") {
          // No PostgreSQL: the API and executors keep everything in the table (docs/dal/d3-chat-path.md).
          f.addEnvironment("DB_BACKEND", "dynamodb");
          f.addEnvironment("CHAT_STORE_MODE", "dal");
          f.addEnvironment("AUTH_STORE_MODE", "dal");
          f.addEnvironment("SPACE_DIRECTORY_MODE", "dal");
        } else {
          // A function environment holds one invocation at a time: a small pool, and Postgres sees
          // (concurrent environments x this) connections.
          f.addEnvironment("DB_POOL_MAX", String(config.dbPoolMax));
        }
        addBusEnvironment(f);
      }
    }
    if (config.workerMode === "dynamodb") {
      // The worker keeps everything in the table, like the API and executors in this mode, and reads
      // the same secret for the model keys and anything else the run path needs.
      const envSecret = secretsmanager.Secret.fromSecretCompleteArn(
        this,
        "WorkerEnvSecret",
        config.envSecretArn,
      );
      envSecret.grantRead(worker);
      worker.addEnvironment("ZIPLINE_ENV_SECRET_ARN", config.envSecretArn);
      worker.addEnvironment("DYNAMODB_TABLE", table.tableName);
      worker.addEnvironment("NODE_ENV", "production");
      worker.addEnvironment("DB_BACKEND", "dynamodb");
    }
    if (lambdaExecutor) {
      for (const f of Object.values(executors)) {
        // The deadline the executor measures elapsed time against (S4); the functions' own timeout.
        f.addEnvironment("RUN_FUNCTION_TIMEOUT_MS", String(Duration.minutes(15).toMilliseconds()));
        for (const [key, value] of Object.entries(config.continuation))
          f.addEnvironment(key, value);
      }
    }

    // --- APIs -------------------------------------------------------------------------------
    this.httpApi = new apigw.HttpApi(this, "HttpApi", {
      apiName: `${name}-http`,
      defaultIntegration: new integrations.HttpLambdaIntegration("ApiIntegration", api),
      // Browsers call the API with the session cookie, so credentials are allowed and the
      // origins are an explicit list (a wildcard is refused with credentials).
      ...(config.corsOrigins.length > 0
        ? {
            corsPreflight: {
              allowOrigins: config.corsOrigins,
              allowCredentials: true,
              allowMethods: [apigw.CorsHttpMethod.ANY],
              allowHeaders: ["content-type", "authorization", "x-run-size"],
              maxAge: Duration.hours(1),
            },
          }
        : {}),
    });

    const wsIntegration = new integrations.WebSocketLambdaIntegration("SocketIntegration", socket);
    const webSocketApi = new apigw.WebSocketApi(this, "WebSocketApi", {
      apiName: `${name}-ws`,
      connectRouteOptions: { integration: wsIntegration },
      disconnectRouteOptions: { integration: wsIntegration },
      defaultRouteOptions: { integration: wsIntegration },
    });
    this.webSocketStage = new apigw.WebSocketStage(this, "WebSocketStage", {
      webSocketApi,
      stageName: config.stage,
      autoDeploy: true,
    });
    for (const f of [api, worker, socket, ...Object.values(executors)]) {
      webSocketApi.grantManageConnections(f);
    }
    // Publishers push through the stage's management endpoint (REALTIME_DRIVER=websocket).
    const managementEndpoint = `https://${webSocketApi.apiId}.execute-api.${config.region}.amazonaws.com/${this.webSocketStage.stageName}`;
    for (const f of [api, worker, ...Object.values(executors)]) {
      f.addEnvironment("REALTIME_WS_ENDPOINT", managementEndpoint);
    }

    // --- Routines: EventBridge Scheduler one-shots (#8) ---------------------------------------
    const scheduleGroup = new scheduler.CfnScheduleGroup(this, "ScheduleGroup", {
      name: `${name}-routines`,
    });
    const schedulerRole = new iam.Role(this, "SchedulerRole", {
      roleName: `${name}-scheduler`,
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": config.account } },
      }),
    });
    bus.grantPublish(schedulerRole);
    for (const f of [api, worker]) {
      f.addToRolePolicy(
        new iam.PolicyStatement({
          actions: [
            "scheduler:CreateSchedule",
            "scheduler:UpdateSchedule",
            "scheduler:DeleteSchedule",
            "scheduler:GetSchedule",
          ],
          resources: [
            `arn:aws:scheduler:${config.region}:${config.account}:schedule/${scheduleGroup.name}/*`,
          ],
        }),
      );
      f.addToRolePolicy(
        new iam.PolicyStatement({ actions: ["iam:PassRole"], resources: [schedulerRole.roleArn] }),
      );
    }

    // --- Reconciler and sweep triggers (B2 follow-up, B5) -------------------------------------
    // Names match the bus driver: topic `reconciler.tick` is the SNS topic `<prefix>reconciler-tick`
    // (BUS_NAME_PREFIX=<name>-). Workers subscribe their own queues to these topics.
    const tickTopic = new sns.Topic(this, "ReconcilerTickTopic", {
      topicName: `${name}-reconciler-tick`,
    });
    const sweepTopic = new sns.Topic(this, "SweepHourlyTopic", {
      topicName: `${name}-sweep-hourly`,
    });
    // Published by the application (see apps/worker serverless-timers and apps/api reconciler-mode).
    const triggerTopics: sns.Topic[] = [];
    for (const topic of ["run.finished", "run.lease-expired", "job.enqueued"]) {
      const trigger = new sns.Topic(
        this,
        `Trigger${topic.replace(/(^|[.-])(\w)/g, (_m, _a, c: string) => c.toUpperCase())}Topic`,
        {
          topicName: `${name}-${topic.replace(/\./g, "-")}`,
        },
      );
      for (const f of [api, worker, ...Object.values(executors)]) trigger.grantPublish(f);
      triggerTopics.push(trigger);
    }
    // The bus envelope the subscribers unpack: a fixed id and key, no payload.
    const triggerEnvelope = (topic: string) =>
      JSON.stringify({ id: topic, idempotencyKey: topic, payload: {} });
    const tickGroup = new scheduler.CfnScheduleGroup(this, "TickScheduleGroup", {
      name: `${name}-ticks`,
    });
    const tickRole = new iam.Role(this, "TickSchedulerRole", {
      roleName: `${name}-tick-scheduler`,
      assumedBy: new iam.ServicePrincipal("scheduler.amazonaws.com", {
        conditions: { StringEquals: { "aws:SourceAccount": config.account } },
      }),
    });
    tickTopic.grantPublish(tickRole);
    new scheduler.CfnSchedule(this, "ReconcilerTickSchedule", {
      name: `${name}-reconciler-tick`,
      groupName: tickGroup.name,
      description: "Publishes reconciler.tick; each message runs one reconciliation pass.",
      scheduleExpression: `rate(${config.reconcilerTickMinutes} ${
        config.reconcilerTickMinutes === 1 ? "minute" : "minutes"
      })`,
      flexibleTimeWindow: { mode: "OFF" },
      target: {
        arn: tickTopic.topicArn,
        roleArn: tickRole.roleArn,
        input: triggerEnvelope("reconciler.tick"),
      },
    }).addDependency(tickGroup);
    new events.Rule(this, "SweepHourlyRule", {
      ruleName: `${name}-sweep-hourly`,
      description: "Publishes sweep.hourly; each message runs the hourly API sweeps once.",
      schedule: events.Schedule.rate(Duration.hours(1)),
      targets: [
        new eventTargets.SnsTopic(sweepTopic, {
          message: events.RuleTargetInput.fromText(triggerEnvelope("sweep.hourly")),
        }),
      ],
    });

    // ZIPLINE_WORKER=dynamodb: the worker takes every reconciliation trigger from one queue (the
    // schedule tick and the run and job triggers), and wake timers land on its wakeups queue. Each
    // message runs one pass; passes are safe to overlap (docs/dal/d6-worker.md).
    if (config.workerMode === "dynamodb") {
      const reconcileDlq = new sqs.Queue(this, "ReconcileDlq", {
        queueName: `${name}-reconcile-dlq`,
        retentionPeriod: Duration.days(14),
        enforceSSL: true,
      });
      const reconcileQueue = new sqs.Queue(this, "ReconcileQueue", {
        queueName: `${name}-reconcile`,
        visibilityTimeout: Duration.minutes(6),
        deadLetterQueue: { queue: reconcileDlq, maxReceiveCount: 5 },
        enforceSSL: true,
      });
      for (const topic of [tickTopic, ...triggerTopics]) {
        topic.addSubscription(
          new subs.SqsSubscription(reconcileQueue, { rawMessageDelivery: true }),
        );
      }
      worker.addEventSource(
        new sources.SqsEventSource(reconcileQueue, {
          batchSize: 10,
          reportBatchItemFailures: true,
        }),
      );
      // A fired wake timer sends its envelope straight to the wakeups queue.
      queues.wakeups.grantSendMessages(schedulerRole);
      worker.addEnvironment("WAKE_SCHEDULER", "aws");
      worker.addEnvironment("WAKE_SCHEDULER_TARGET_ARN", queues.wakeups.queueArn);
      worker.addEnvironment("WAKE_SCHEDULER_ROLE_ARN", schedulerRole.roleArn);
      worker.addEnvironment("WAKE_SCHEDULER_GROUP", `${name}-routines`);
    }

    if (config.webHosting === "s3") {
      new ZiplineWeb(this, "Web", {
        name,
        account: config.account,
        httpApiEndpoint: this.httpApi.apiEndpoint,
      });
    }

    new CfnOutput(this, "HttpApiUrl", { value: this.httpApi.apiEndpoint });
    new CfnOutput(this, "WebSocketUrl", { value: this.webSocketStage.url });
    new CfnOutput(this, "RealtimeGrantSecretArn", { value: grantSecret.secretArn });
    new CfnOutput(this, "BusTopicArn", { value: bus.topicArn });
    new CfnOutput(this, "ReconcilerTickTopicArn", { value: tickTopic.topicArn });
    new CfnOutput(this, "SweepHourlyTopicArn", { value: sweepTopic.topicArn });
    new CfnOutput(this, "TableName", { value: table.tableName });
  }
}
