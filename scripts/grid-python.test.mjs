import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { readFileSync } from "node:fs";

test("grid Python commands set a portable import path, preserve args and propagate failures", () => {
  const script = resolve("scripts/grid-python.mjs");
  const env = { ...process.env, GRIDPULSE_PYTHON: process.execPath, PYTHONPATH: "extra path" };
  const result = spawnSync(process.execPath, [script, "-e", "console.log(JSON.stringify({path:process.env.PYTHONPATH, args:process.argv.slice(1)}));", "--", "a b", "x:y"], { env, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { path: [resolve("services/grid-data/src"), "extra path"].join(delimiter), args: ["a b", "x:y"] });
  const failure = spawnSync(process.execPath, [script, "-e", "process.exit(7)"], { env });
  assert.equal(failure.status, 7);
});

test("data processing and canonical validation npm entrypoints do not require PowerShell", () => {
  const { scripts } = JSON.parse(readFileSync("package.json", "utf8"));
  for (const [name, command] of Object.entries(scripts)) {
    if (name.startsWith("grid:") || name === "verify:canonical") assert.doesNotMatch(command, /powershell/i);
  }
  assert.match(scripts["grid:test"], /grid-python\.mjs -m unittest/);
  assert.equal(scripts["verify:canonical"], "node scripts/verify-canonical-analytics.mjs");
});
