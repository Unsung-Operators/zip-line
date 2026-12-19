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
}

export const DEFAULT_ACCOUNT = "840854325365";
export const DEFAULT_REGION = "us-east-1";

export function readConfig(env: NodeJS.ProcessEnv = process.env): ZiplineConfig {
  const stage = env.ZIPLINE_STAGE?.trim() || "nonprod";
  if (!/^[a-z][a-z0-9-]{1,20}$/.test(stage)) {
    throw new Error(`ZIPLINE_STAGE must be lowercase letters, digits and dashes: ${stage}`);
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
