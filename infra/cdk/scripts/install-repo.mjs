// First step of the CDK `build`: the Lambda bundles (API, socket, executor) are built from the
// repo's own packages, so they need the repo root's dependencies. This project has its own
// lockfile, so the root is not installed by the deploy workflow's `pnpm install` here. Without
// them the bundles fail and the functions silently keep their placeholder handler.
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
if (existsSync(resolve(root, "node_modules/esbuild"))) process.exit(0);
const result = spawnSync("pnpm", ["install", "--frozen-lockfile"], {
  cwd: root,
  stdio: "inherit",
});
if (result.status !== 0) {
  console.warn(
    "install-repo: installing the repo's dependencies failed; the Lambda bundles may keep their placeholder handler.",
  );
}
