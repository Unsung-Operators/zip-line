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
  /** Directory holding the bundled socket Lambda (`scripts/build-socket.mjs`); unset keeps the placeholder. */
  socketCodeDir?: string;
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
    ...(env.ZIPLINE_SOCKET_CODE_DIR?.trim()
      ? { socketCodeDir: env.ZIPLINE_SOCKET_CODE_DIR.trim() }
      : {}),
  };
}

export const prefix = (config: ZiplineConfig) => `zipline-${config.stage}`;

function readWebHosting(value: string | undefined): "docker" | "s3" {
  const v = value?.trim().toLowerCase() || "docker";
  if (v !== "docker" && v !== "s3")
    throw new Error(`ZIPLINE_WEB_HOSTING must be docker or s3: ${v}`);
  return v;
}
