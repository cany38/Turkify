import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const testsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../tests");
const suites = readdirSync(testsDir)
  .filter((name) => name.endsWith(".spec.mjs"))
  .filter((name) => /\bnode:test\b/.test(readFileSync(path.join(testsDir, name), "utf8")))
  .sort();

if (suites.length === 0) {
  console.log("No node:test suites found.");
  process.exit(0);
}

const result = spawnSync(
  process.execPath,
  [
    "--disable-warning=MODULE_TYPELESS_PACKAGE_JSON",
    "--test",
    ...suites.map((name) => path.join(testsDir, name)),
  ],
  { stdio: "inherit" },
);

process.exit(result.status ?? 1);