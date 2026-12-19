// Bundles the API Lambda (apps/api/src/lambda/handler.ts) into dist/api/index.js. Runs as part of
// the CDK `build` step. Without the monorepo's dependencies it leaves the placeholder handler in
// place and says so, so `cdk synth` still works.
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const out = resolve(here, "../dist/api");
const entry = join(root, "apps/api/src/lambda/handler.ts");

let build;
try {
  ({ build } = createRequire(join(root, "package.json"))("esbuild"));
} catch {
  console.warn(
    "build-api-lambda: esbuild not found (run pnpm install at the repo root); the API Lambda keeps its placeholder handler.",
  );
  process.exit(0);
}
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });
try {
  await build({
    entryPoints: [entry],
    outfile: join(out, "index.js"),
    bundle: true,
    platform: "node",
    target: "node22",
    format: "cjs",
    // The Node.js 22 Lambda runtime provides AWS SDK v3.
    external: ["@aws-sdk/*"],
    minify: true,
    legalComments: "none",
    logLevel: "warning",
  });
} catch {
  console.warn(
    "build-api-lambda: bundling failed (are the repo dependencies installed?); the API Lambda keeps its placeholder handler.",
  );
  rmSync(out, { recursive: true, force: true });
  process.exit(0);
}
console.log(`build-api-lambda: wrote ${join(out, "index.js")}`);
