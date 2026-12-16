import { App, CliCredentialsStackSynthesizer, Tags } from "aws-cdk-lib";
import { prefix, readConfig } from "../lib/config.js";
import { ZiplineServerlessStack } from "../lib/serverless-stack.js";

export function buildApp(env: NodeJS.ProcessEnv = process.env) {
  const config = readConfig(env);
  const app = new App();
  const stack = new ZiplineServerlessStack(app, `${prefix(config)}-serverless`, {
    stackName: `${prefix(config)}-serverless`,
    env: { account: config.account, region: config.region },
    // Deploy with the caller's (OIDC) credentials directly: no cdk-* bootstrap roles, whose names
    // fall outside the zipline-<stage>- prefix the deploy role is scoped to. Inline code only, so
    // no asset bucket is needed.
    // The template is over CloudFormation's 51 KB inline limit, so cdk uploads it to this bucket
    // (created once by hand or by the deploy workflow; see README).
    synthesizer: new CliCredentialsStackSynthesizer({
      fileAssetsBucketName: `${prefix(config)}-cdk-assets-${config.account}-${config.region}`,
      bucketPrefix: "templates/",
    }),
    config,
  });
  Tags.of(app).add("project", "zip-line");
  Tags.of(app).add("stage", config.stage);
  return { app, stack, config };
}

if (process.argv[1]?.endsWith("zipline.ts")) {
  buildApp().app.synth();
}
