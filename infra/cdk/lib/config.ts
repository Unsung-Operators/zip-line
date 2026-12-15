/** Deployment settings for the serverless stack, read from the environment with safe defaults. */
export interface ZiplineConfig {
  /** Stage name; every stack, role and policy name starts with `zipline-<stage>-`. */
  stage: string;
  account: string;
  region: string;
  /** Days CloudWatch keeps Lambda and API logs. */
  logRetentionDays: number;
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
  };
}

export const prefix = (config: ZiplineConfig) => `zipline-${config.stage}`;
