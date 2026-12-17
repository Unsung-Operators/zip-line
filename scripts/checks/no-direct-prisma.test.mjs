import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

// New data access goes through a store in packages/dal (or packages/db for the Postgres
// implementation), so a DynamoDB backend can implement the same operation. Code that already
// calls Prisma directly is listed in the baseline; converting an area removes its files from it.
// Run with UPDATE_BASELINE=1 to drop entries that no longer match (it never adds one).
const BASELINE = new URL("./no-direct-prisma.baseline.json", import.meta.url);

const DIRECT_PRISMA =
  /\b(?:prisma|tx|db|client)\.(?:\$queryRaw|\$executeRaw|\$transaction|[a-z][A-Za-z]*\.(?:find\w*|create\w*|update\w*|delete\w*|upsert|count|aggregate|groupBy))\b/;

const isTest = (file) => /\.(?:test|spec)\.[^/]+$|(?:^|\/)(?:e2e|test-support)\//.test(file);

/** Source files outside the store layer that call Prisma directly. */
function directPrismaFiles(files = trackedFiles(), read = (file) => readFileSync(file, "utf8")) {
  return files
    .filter((file) => /\.(?:ts|tsx)$/.test(file))
    .filter((file) => !file.startsWith("packages/db/") && !file.startsWith("packages/dal/"))
    .filter((file) => !isTest(file))
    .filter((file) => DIRECT_PRISMA.test(read(file)))
    .sort();
}

function trackedFiles() {
  return execFileSync("git", ["ls-files"], { encoding: "utf8", maxBuffer: 64 << 20 })
    .split("\n")
    .filter(Boolean);
}

test("flags a direct Prisma call outside the store layer, and not a store or a test", () => {
  const sources = {
    "apps/api/a.ts": "await prisma.thread.findMany({});",
    "apps/api/b.ts": "const rows = await tx.$queryRaw`SELECT 1`;",
    "apps/api/c.ts": "await dal.store(Threads).listOpen(botId);",
    "apps/api/a.test.ts": "await prisma.thread.findMany({});",
    "packages/db/src/x.ts": "await prisma.thread.findMany({});",
    "packages/dal/src/y.ts": "await prisma.thread.findMany({});",
  };
  assert.deepEqual(
    directPrismaFiles(Object.keys(sources), (file) => sources[file]),
    ["apps/api/a.ts", "apps/api/b.ts"],
  );
});

test("no new direct Prisma use outside the store layer", () => {
  const allowed = new Set(JSON.parse(readFileSync(BASELINE, "utf8")));
  const current = directPrismaFiles();
  const added = current.filter((file) => !allowed.has(file));
  assert.deepEqual(
    added,
    [],
    `These files call Prisma directly. Put the operation in a store (packages/dal) instead: ${added.join(", ")}`,
  );
  const stale = [...allowed].filter((file) => !current.includes(file));
  if (stale.length && process.env.UPDATE_BASELINE === "1") {
    writeFileSync(
      BASELINE,
      `${JSON.stringify(
        current.filter((file) => allowed.has(file)),
        null,
        2,
      )}\n`,
    );
    return;
  }
  assert.deepEqual(
    stale,
    [],
    "These files no longer call Prisma directly; remove them from no-direct-prisma.baseline.json (UPDATE_BASELINE=1).",
  );
});
