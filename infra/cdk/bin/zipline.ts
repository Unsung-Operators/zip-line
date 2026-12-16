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

if (process.argv[1]?.endsWith("zipline.ts")) {
  buildApp().app.synth();
}
