// Bundles the run executor Lambda (apps/worker/src/lambda/executor.ts) into dist/executor/index.mjs (ESM: the worker's startup uses top-level await). Runs as part of
// the CDK `build` step. Without the monorepo's dependencies it leaves the placeholder handler in
// place and says so, so `cdk synth` still works.
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const out = resolve(here, "../dist/executor");
const entry = join(root, "apps/worker/src/lambda/executor.ts");

let build;
try {
  ({ build } = createRequire(join(root, "package.json"))("esbuild"));
} catch {
  console.warn(
    "build-executor-lambda: esbuild not found (run pnpm install at the repo root); the executor Lambdas keep their placeholder handler.",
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
    "build-executor-lambda: bundling failed (are the repo dependencies installed?); the executor Lambdas keep their placeholder handler.",
  );
  rmSync(out, { recursive: true, force: true });
  process.exit(0);
}
console.log(`build-executor-lambda: wrote ${join(out, "index.mjs")}`);
