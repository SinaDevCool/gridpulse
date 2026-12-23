import { spawnSync } from "node:child_process";
import { delimiter, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const source = resolve(root, "services/grid-data/src");
// Keep interpreter selection explicit and preserve additional import paths.
const python = process.env.GRIDPULSE_PYTHON || "python";
const result = spawnSync(python, process.argv.slice(2), {
  cwd: root,
  stdio: "inherit",
  env: {
    ...process.env,
    PYTHONPATH: [source, process.env.PYTHONPATH].filter(Boolean).join(delimiter),
  },
  windowsHide: true,
});
if (result.error) console.error(result.error.message);
process.exitCode = result.status ?? 1;
