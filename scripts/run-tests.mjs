import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const dexOnly = process.argv.slice(2).includes("--dex-only");
const testsDir = path.resolve(process.cwd(), "tests");
const dexTests = fs
  .readdirSync(testsDir)
  .filter((name) => /^dex-.*\.test\.ts$/.test(name))
  .sort()
  .map((name) => path.posix.join("tests", name));
const stockTests = fs
  .readdirSync(testsDir)
  .filter((name) => /^stock-.*\.test\.ts$/.test(name))
  .sort()
  .map((name) => path.posix.join("tests", name));

const files = dexOnly
  ? dexTests
  : ["tests/core.test.ts", ...dexTests, ...stockTests];
if (files.length === 0) {
  console.error("No test files matched.");
  process.exit(1);
}

const result = spawnSync(
  process.execPath,
  ["--use-system-ca", "./node_modules/tsx/dist/cli.mjs", "--test", ...files],
  { stdio: "inherit" }
);

if (result.error) {
  console.error(result.error);
  process.exit(1);
}
process.exit(result.status ?? 1);
