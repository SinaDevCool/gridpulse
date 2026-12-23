import { spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const backtest = resolve(root, "..", "GridPulse-Fullb");
if (!existsSync(join(backtest, "pyproject.toml"))) {
  console.error("Expected sibling GridPulse-Fullb repository was not found.");
  process.exit(1);
}
const python = process.env.GRIDPULSE_PYTHON || "python";
const backtestPython = process.env.GRIDPULSE_BACKTEST_PYTHON ||
  join(backtest, ".venv", process.platform === "win32" ? "Scripts/python.exe" : "bin/python");
const npmCli = process.env.npm_execpath;
if (!npmCli) {
  console.error("Run through npm run verify:canonical.");
  process.exit(1);
}
const slow = process.env.GRIDPULSE_RUN_SLOW === "1";
const env = { ...process.env, PYTHONPATH: [join(root, "services/grid-data/src"), process.env.PYTHONPATH].filter(Boolean).join(delimiter) };
function gate(name, file, args, cwd = root, childEnv = process.env) {
  console.log(`[canonical-gate] ${name}`);
  const result = spawnSync(file, args, { cwd, env: childEnv, stdio: "inherit", windowsHide: true });
  if (result.error) console.error(result.error.message);
  if (result.status !== 0) process.exit(result.status ?? 1);
}
const npm = (name, ...args) => gate(name, process.execPath, [npmCli, ...args]);
npm("Production TypeScript", "run", "typecheck");
npm("Production contracts", "exec", "--", "vitest", "run", "src/features/analytics/contracts.test.ts", "src/lib/analytics-api.test.ts", "src/components/product/product-navigation.test.ts", "src/config/product-mode.test.ts");
gate("Production Python API", python, ["-m", "pytest", "services/grid-data/tests/test_api.py", "services/grid-data/tests/test_canonical_engine_integration.py", "services/grid-data/tests/test_architecture_boundaries.py", "-q"], root, env);
if (slow) {
  for (const [name, script] of [["Production full unit suite", "test"], ["Production encoding", "check:encoding"], ["Production client and SSR build", "build"], ["Power Finder end-to-end", "test:e2e:finder"]])
    npm(name, "run", script);
  if (process.env.GRIDPULSE_RUN_EXTERNAL === "1")
    npm("Deployed Public Finder security", "run", "security:public-finder");
  else console.log("[canonical-gate] Deployed security probe skipped; set GRIDPULSE_RUN_EXTERNAL=1 only against the release environment.");
}
const back = (name, ...args) => gate(name, backtestPython, ["-m", ...args], backtest);
// Python glob expansion is explicit: spawn does not invoke a shell.
const applicationTests = readdirSync(join(backtest, "tests"))
  .filter(name => /^test_application_.*\.py$/.test(name)).sort().map(name => `tests/${name}`);
back("Backtest fast suite", "pytest", "-m", "not slow", "-q");
back("Backtest application typing", "mypy", "src/capacity_backtest/application");
back("Backtest lint", "ruff", "check", "src/capacity_backtest/application", ...applicationTests);
if (slow) {
  for (const [name, file] of [
    ["public capacity data", "test_capacity_real_public.py"],
    ["capacity pipeline", "test_capacity_study_pipeline_integration.py"],
    ["network study", "test_network_study.py"],
    ["research pipeline", "test_research_pipeline.py"],
  ]) back(`Backtest slow: ${name}`, "pytest", `tests/${file}`, "--run-slow", "-q");
} else console.log("[canonical-gate] Slow suite skipped; set GRIDPULSE_RUN_SLOW=1 for release qualification.");
console.log("[canonical-gate] All requested gates passed.");
