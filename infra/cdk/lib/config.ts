/** Deployment settings for the serverless stack, read from the environment with safe defaults. */
export interface ZiplineConfig {
  /** Stage name; every stack, role and policy name starts with `zipline-<stage>-`. */
  stage: string;
  account: string;
  region: string;
  /** Days CloudWatch keeps Lambda and API logs. */
  logRetentionDays: number;
  /** Where the web front end is served: `docker` (today's web image, default) or `s3` (S3 + CloudFront). */
  webHosting: "docker" | "s3";
  /** Minutes between `reconciler.tick` messages (RECONCILER_MODE=scheduled); 1-5, default 5. */
  reconcilerTickMinutes: number;
  /** Browser origins the HTTP API allows with credentials (ZIPLINE_CORS_ORIGINS, comma-separated); empty adds no CORS. */
  corsOrigins: string[];
  /** Executor size tiers, one Lambda function each (ZIPLINE_RUN_SIZES, `name=MB` pairs); the list is easy to change. */
  runSizes: { name: string; memoryMb: number }[];
  /** The tier a run starts on when nothing more specific is set (ZIPLINE_RUN_SIZE_DEFAULT). */
  defaultRunSize: string;
  /** `lambda` sets RUN_EXECUTOR=lambda on the API, worker and executors; `local` (default) keeps runs in-process. */
  runExecutor: "local" | "lambda";
  /** Secrets Manager secret (JSON of environment variables, e.g. DATABASE_URL) the API and executors read at cold start (ZIPLINE_ENV_SECRET_ARN); empty adds none. */
  envSecretArn: string;
  /** Postgres connections each API or executor environment may open (ZIPLINE_DB_POOL_MAX, default 2). */
  dbPoolMax: number;
  /** `dynamodb` (ZIPLINE_CHAT_STORE) runs the API and executors on the DynamoDB chat path with no PostgreSQL; default `postgres` changes nothing. */
  chatStore: "postgres" | "dynamodb";
  /** `dynamodb` (ZIPLINE_WORKER) deploys the real `-worker` Lambda (routines, wakeups, reconciler) on the table; needs ZIPLINE_CHAT_STORE=dynamodb. Default `placeholder`. */
  workerMode: "placeholder" | "dynamodb";
  /** S4 settings passed to the executors when set: ZIPLINE_RUN_CONTINUE_AT, ZIPLINE_RUN_AUTO_UPSIZE, ZIPLINE_RUN_SIZE_WORK. */
  continuation: Record<string, string>;
}

const DEFAULT_RUN_SIZES =
  "256mb=256,512mb=512,1gb=1024,2gb=2048,3gb=3072,4gb=4096,6gb=6144,8gb=8192,10gb=10240";

export const DEFAULT_ACCOUNT = "840854325365";
export const DEFAULT_REGION = "us-east-1";

export function readConfig(env: NodeJS.ProcessEnv = process.env): ZiplineConfig {
  const stage = env.ZIPLINE_STAGE?.trim() || "nonprod";
  if (!/^[a-z][a-z0-9-]{1,20}$/.test(stage)) {
    throw new Error(`ZIPLINE_STAGE must be lowercase letters, digits and dashes: ${stage}`);
  }
  if (
    readChatStore(env.ZIPLINE_CHAT_STORE) === "dynamodb" &&
    !readSecretArn(env.ZIPLINE_ENV_SECRET_ARN)
  ) {
    throw new Error(
      "ZIPLINE_CHAT_STORE=dynamodb needs ZIPLINE_ENV_SECRET_ARN (AUTH_SECRET and the model key)",
    );
  }
  return {
    stage,
    // Hardcoded defaults: no context lookups, so synth needs no AWS credentials.
    account: env.ZIPLINE_AWS_ACCOUNT?.trim() || DEFAULT_ACCOUNT,
    region: env.ZIPLINE_AWS_REGION?.trim() || DEFAULT_REGION,
    logRetentionDays: Number(env.ZIPLINE_LOG_RETENTION_DAYS ?? 14) || 14,
    webHosting: readWebHosting(env.ZIPLINE_WEB_HOSTING),
    reconcilerTickMinutes: readTickMinutes(env.ZIPLINE_RECONCILER_TICK_MINUTES),
    corsOrigins: (env.ZIPLINE_CORS_ORIGINS ?? "")
      .split(",")
      .map((origin) => origin.trim())
      .filter(Boolean),
    ...readRunSizes(env),
    chatStore: readChatStore(env.ZIPLINE_CHAT_STORE),
    workerMode: readWorkerMode(env),
    envSecretArn: readSecretArn(env.ZIPLINE_ENV_SECRET_ARN),
    dbPoolMax: readPoolMax(env.ZIPLINE_DB_POOL_MAX),
    continuation: readContinuation(env),
  };
}

export const prefix = (config: ZiplineConfig) => `zipline-${config.stage}`;

function readWebHosting(value: string | undefined): "docker" | "s3" {
  const v = value?.trim().toLowerCase() || "docker";
  if (v !== "docker" && v !== "s3")
    throw new Error(`ZIPLINE_WEB_HOSTING must be docker or s3: ${v}`);
  return v;
}

function readTickMinutes(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 5;
  const minutes = Number(value);
  if (!Number.isInteger(minutes) || minutes < 1 || minutes > 5)
    throw new Error(`ZIPLINE_RECONCILER_TICK_MINUTES must be a whole number from 1 to 5: ${value}`);
  return minutes;
}

function readRunSizes(env: NodeJS.ProcessEnv) {
  const runSizes = (env.ZIPLINE_RUN_SIZES?.trim() || DEFAULT_RUN_SIZES).split(",").map((pair) => {
    const [name = "", mb = ""] = pair.trim().split("=");
    const memoryMb = Number(mb);
    if (
      !/^[a-z0-9]+$/.test(name) ||
      !Number.isInteger(memoryMb) ||
      memoryMb < 128 ||
      memoryMb > 10240
    )
      throw new Error(`ZIPLINE_RUN_SIZES entries look like 512mb=512 (128-10240 MB): ${pair}`);
    return { name, memoryMb };
  });
  const defaultRunSize = env.ZIPLINE_RUN_SIZE_DEFAULT?.trim() || "512mb";
  if (!runSizes.some((size) => size.name === defaultRunSize))
    throw new Error(`ZIPLINE_RUN_SIZE_DEFAULT must be one of ZIPLINE_RUN_SIZES: ${defaultRunSize}`);
  const executor = env.ZIPLINE_RUN_EXECUTOR?.trim().toLowerCase() || "local";
  if (executor !== "local" && executor !== "lambda")
    throw new Error(`ZIPLINE_RUN_EXECUTOR must be local or lambda: ${executor}`);
  return { runSizes, defaultRunSize, runExecutor: executor } as const;
}

function readChatStore(value: string | undefined): "postgres" | "dynamodb" {
  const store = value?.trim().toLowerCase() || "postgres";
  if (store !== "postgres" && store !== "dynamodb")
    throw new Error(`ZIPLINE_CHAT_STORE must be postgres or dynamodb: ${value}`);
  return store;
}

function readWorkerMode(env: NodeJS.ProcessEnv): "placeholder" | "dynamodb" {
  const mode = env.ZIPLINE_WORKER?.trim().toLowerCase() || "placeholder";
  if (mode !== "placeholder" && mode !== "dynamodb")
    throw new Error(`ZIPLINE_WORKER must be placeholder or dynamodb: ${env.ZIPLINE_WORKER}`);
  if (mode === "dynamodb" && readChatStore(env.ZIPLINE_CHAT_STORE) !== "dynamodb")
    throw new Error("ZIPLINE_WORKER=dynamodb needs ZIPLINE_CHAT_STORE=dynamodb");
  return mode;
}

function readSecretArn(value: string | undefined): string {
  const arn = value?.trim() ?? "";
  if (arn && !/^arn:aws[a-z-]*:secretsmanager:[a-z0-9-]+:\d{12}:secret:.+/.test(arn))
    throw new Error(`ZIPLINE_ENV_SECRET_ARN must be a Secrets Manager secret ARN: ${arn}`);
  return arn;
}

function readPoolMax(value: string | undefined): number {
  if (value === undefined || value.trim() === "") return 2;
  const max = Number(value);
  if (!Number.isInteger(max) || max < 1 || max > 20)
    throw new Error(`ZIPLINE_DB_POOL_MAX must be a whole number from 1 to 20: ${value}`);
  return max;
}

function readContinuation(env: NodeJS.ProcessEnv): Record<string, string> {
  const settings: Record<string, string> = {};
  for (const [from, to] of [
    ["ZIPLINE_RUN_CONTINUE_AT", "RUN_CONTINUE_AT"],
    ["ZIPLINE_RUN_AUTO_UPSIZE", "RUN_AUTO_UPSIZE"],
    ["ZIPLINE_RUN_SIZE_WORK", "LAMBDA_RUN_SIZE_WORK"],
  ] as const) {
    const value = env[from]?.trim();
    if (value) settings[to] = value;
  }
  return settings;
}
