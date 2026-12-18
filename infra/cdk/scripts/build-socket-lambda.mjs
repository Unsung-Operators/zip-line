// Bundles the WebSocket Lambda (packages/adapters/.../lambda-entry.ts) into dist/socket/index.js.
// Runs as the CDK `build` step. It needs the monorepo's dependencies (esbuild); when they are not
// installed it leaves the placeholder handler in place and says so, so `cdk synth` still works.
import { mkdirSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const root = resolve(here, "../../..");
const out = resolve(here, "../dist/socket");
const entry = join(root, "packages/adapters/src/notifications/websocket/lambda-entry.ts");

let build;
try {
  ({ build } = createRequire(join(root, "package.json"))("esbuild"));
} catch {
  console.warn(
    "build-socket-lambda: esbuild not found (run pnpm install at the repo root); the socket Lambda keeps its placeholder handler.",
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
    "build-socket-lambda: bundling failed (are the repo dependencies installed?); the socket Lambda keeps its placeholder handler.",
  );
  rmSync(out, { recursive: true, force: true });
  process.exit(0);
}
console.log(`build-socket-lambda: wrote ${join(out, "index.js")}`);
