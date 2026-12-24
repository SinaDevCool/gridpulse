// Qualify the exact candidate and attach secrets to that same deployment, not
// to the previously active Worker. Never print raw CLI output or secret values.
import { readFile, mkdir, writeFile, mkdtemp, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";
import { fileURLToPath } from "node:url";
import { qualifyReader } from "./neon-finder-deployment.mjs";
import { copilotReleaseSecrets } from "./configure-copilot-secret.mjs";
import { previousWorkerState } from "./finder-rollback-state.mjs";
import { verifyCandidate } from "./candidate-artifact.mjs";
import targets from "../deployment/neon-finder/targets.json" with { type: "json" };
import release from "../deployment/neon-finder/release.json" with { type: "json" };

export function verifyReleaseTarget(config, environment) {
  const target = targets[environment];
  if (!target || config.name !== target.worker ||
    config.vars?.PUBLIC_FINDER_ENVIRONMENT !== environment ||
    config.vars?.PUBLIC_FINDER_PROVIDER !== "neon" ||
    config.vars?.NEON_FINDER_HOST !== target.pooledHost ||
    config.vars?.FINDER_DATA_RELEASE !== release.id ||
    config.vars?.FINDER_DATA_SHA256 !== release.manifestSha256)
    throw new Error("Packaged Finder target mismatch");
  return target;
}

// Diagnostics must not re-emit an API body, CLI stdout/stderr, URLs or env values.
export function safeFailure(result) {
  const raw = String(result.stderr ?? "") + "\n" + String(result.stdout ?? "");
  const codes = [...new Set([...raw.matchAll(/\[code:\s*(\d{1,6})\]/gi)].map(m => m[1]))].slice(0, 5);
  return `exit=${Number.isInteger(result.status) ? result.status : "unavailable"}${result.error?.code === "ETIMEDOUT" ? ", timeout" : ""}${codes.length ? ", Cloudflare API code(s)=" + codes.join(",") : ""}`;
}

export async function publishQualifiedWorker({ env = process.env, cwd = process.cwd(), run = spawnSync, qualify = qualifyReader, verify = verifyCandidate, tempRoot = tmpdir() } = {}) {
  const environment = env.FINDER_DEPLOYMENT_ENVIRONMENT;
  const configPath = "dist/server/wrangler.json";
  const config = JSON.parse(await readFile(join(cwd, configPath), "utf8"));
  const target = verifyReleaseTarget(config, environment);
  const credential = env.NEON_DATABASE_URL;
  const secrets = { NEON_DATABASE_URL: credential, ...(environment === "production" ? copilotReleaseSecrets(env) : {}) };
  try { await qualify(credential, environment); } catch { throw new Error("Finder reader qualification failed"); }
  console.log("Qualified read-only Finder credential for " + environment + ".");
  const childEnv = { ...env };
  for (const key of ["NEON_DATABASE_URL", "OPENAI_API_KEY", "META_API_KEY", ...Object.keys(secrets)]) delete childEnv[key];
  const cli = (args, timeout) => run(process.execPath, ["node_modules/wrangler/bin/wrangler.js", ...args], {
    cwd, env: childEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], windowsHide: true,
    timeout, maxBuffer: 8 * 1024 * 1024,
  });
  const history = cli(["deployments", "list", "--config", configPath, "--json"], 120000);
  if (history.status !== 0) throw new Error("Cannot record existing deployment for rollback: " + safeFailure(history));
  const prior = previousWorkerState(JSON.parse(history.stdout), environment, target.worker);
  await mkdir(join(cwd, ".release-state"), { recursive: true });
  await writeFile(join(cwd, `.release-state/${environment}-previous.json`), JSON.stringify(prior, null, 2), { flag: "wx" });
  await verify(join(cwd, "dist"), env.GITHUB_SHA, `${env.GITHUB_RUN_ID}-${env.GITHUB_RUN_ATTEMPT}`);
  // Wrangler 4.164.0 supports an additive JSON secrets file on deploy. It is
  // created outside the checkout/artifact, mode 0600, and removed on every exit.
  const dir = await mkdtemp(join(tempRoot, "gridpulse-release-secrets-"));
  try {
    const file = join(dir, "secrets.json");
    await writeFile(file, JSON.stringify(secrets), { mode: 0o600, flag: "wx" });
    const deployment = cli(["deploy", "--config", configPath, "--secrets-file", file], 300000);
    if (deployment.status !== 0) throw new Error("Qualified Worker deployment failed: " + safeFailure(deployment));
    const id = String(deployment.stdout).match(/Current Version ID:\s*([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})/i)?.[1];
    console.log("Published qualified " + environment + " Worker and server secrets" + (id ? "; version " + id : "") + ".");
  } finally { await rm(dir, { recursive: true, force: true }); }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // Known failures are generated above; never print arbitrary thrown exceptions.
  publishQualifiedWorker().catch(error => {
    const msg = String(error?.message ?? "");
    console.error(/^(?:Packaged Finder target mismatch|Finder reader qualification failed|Unsupported copilot provider\.|Production copilot credentials\/configuration missing\.|Invalid trusted analytics URL\.|Trusted analytics URL must be HTTPS without credentials or query parameters\.|Unsupported fallback provider\.|Configured fallback credential missing\.|Cannot record existing deployment for rollback: exit=|Qualified Worker deployment failed: exit=)/.test(msg) ? msg : "Qualified Worker preparation or publication failed; no credential output retained.");
    process.exitCode = 1;
  });
}
