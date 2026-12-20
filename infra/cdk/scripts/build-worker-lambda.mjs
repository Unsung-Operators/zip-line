// Bundles the DynamoDB worker Lambda (apps/worker/src/lambda/dynamo-worker.ts) into dist/worker/index.mjs. Runs as part of
// the CDK `build` step. Without the monorepo's dependencies it leaves the placeholder handler in
// place and says so, so `cdk synth` still works.
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const out = resolve(here, "../dist/worker");
const entry = join(root, "apps/worker/src/lambda/dynamo-worker.ts");

let build;
try {
  ({ build } = createRequire(join(root, "package.json"))("esbuild"));
} catch {
  console.warn(
    "build-worker-lambda: esbuild not found (run pnpm install at the repo root); the worker Lambda keeps their placeholder handler.",
  );
  process.exit(0);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
try {
  await build({
    entryPoints: [entry],
    outfile: join(out, "index.mjs"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    // The Node.js 22 Lambda runtime provides AWS SDK v3.
    external: ["@aws-sdk/*"],
    // Packages that need `require` or __dirname inside an ES module.
    banner: {
      js: "import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);",
    },
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
} catch {
  console.warn(
    "build-worker-lambda: bundling failed (are the repo dependencies installed?); the worker Lambda keeps their placeholder handler.",
  );
  rmSync(out, { recursive: true, force: true });
  process.exit(0);
}
console.log(`build-worker-lambda: wrote ${join(out, "index.mjs")}`);
