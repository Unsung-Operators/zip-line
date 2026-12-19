import { readFileSync } from "node:fs";
import { App, Tags } from "aws-cdk-lib";
import { prefix, readConfig } from "../lib/config.js";
import { ZiplineServerlessStack } from "../lib/serverless-stack.js";

export function buildApp(env: NodeJS.ProcessEnv = process.env) {
  const config = readConfig(env);
  const app = new App();
  const stack = new ZiplineServerlessStack(app, `${prefix(config)}-serverless`, {
    stackName: `${prefix(config)}-serverless`,
    env: { account: config.account, region: config.region },
    // Default synthesizer: deploys through the CDKToolkit bootstrap (cdk-hnb659fds-*) roles and
    // asset bucket; the OIDC deploy role may only assume cdk-* roles.
    config,
  });
  Tags.of(app).add("project", "zip-line");
  Tags.of(app).add("stage", config.stage);
  return { app, stack, config };
}

/**
 * `deploy.env` holds the opt-in settings a deploy uses (KEY=value lines, `#` comments). A variable
 * set in the process environment wins, and a blank value counts as unset.
 */
export function readDeployEnv(
  env: NodeJS.ProcessEnv = process.env,
  file = new URL("../deploy.env", import.meta.url),
): NodeJS.ProcessEnv {
  const merged: NodeJS.ProcessEnv = {};
  for (const line of readFileSync(file, "utf8").split("\n")) {
    const match = /^\s*([A-Z][A-Z0-9_]*)\s*=\s*(.*?)\s*$/.exec(line);
    if (match?.[1] && match[2]) merged[match[1]] = match[2];
  }
  for (const [key, value] of Object.entries(env)) if (value) merged[key] = value;
  return merged;
}

if (process.argv[1]?.endsWith("zipline.ts")) {
  buildApp(readDeployEnv()).app.synth();
}
