import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, writeFile, rm, readdir, readFile } from "node:fs/promises";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { publishQualifiedWorker, safeFailure } from "./publish-qualified-worker.mjs";
import targets from "../deployment/neon-finder/targets.json" with { type: "json" };
import release from "../deployment/neon-finder/release.json" with { type: "json" };

const prior = "11111111-1111-1111-1111-111111111111";
async function fixture(t, environment = "production") {
  const cwd = await mkdtemp(join(tmpdir(), "gridpulse-publish-test-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  const tempRoot = join(cwd, "temp");
  await mkdir(join(cwd, "dist/server"), { recursive: true });
  await mkdir(tempRoot);
  await writeFile(join(cwd, "dist/server/wrangler.json"), JSON.stringify({name: targets[environment].worker, vars: {PUBLIC_FINDER_ENVIRONMENT: environment, PUBLIC_FINDER_PROVIDER: "neon", NEON_FINDER_HOST: targets[environment].pooledHost, FINDER_DATA_RELEASE: release.id, FINDER_DATA_SHA256: release.manifestSha256}}));
  const env = { FINDER_DEPLOYMENT_ENVIRONMENT: environment, NEON_DATABASE_URL: "fixture-db-secret", OPENAI_API_KEY: "fixture-openai-secret", META_API_KEY: "fixture-meta-secret", COPILOT_PROVIDER: "meta", COPILOT_FALLBACK_PROVIDER: "openai", COPILOT_ANALYTICS_URL: "https://example.test", GITHUB_SHA: "a".repeat(40), GITHUB_RUN_ID: "1", GITHUB_RUN_ATTEMPT: "1" };
  const calls = [];
  const qualify = async (value, target) => { assert.equal(value, env.NEON_DATABASE_URL); assert.equal(target, environment); calls.push("qualify"); };
  const verify = async (path, sha, run) => { assert.equal(path, join(cwd,"dist")); assert.equal(sha, env.GITHUB_SHA); assert.equal(run,"1-1"); calls.push("verify"); };
  const run = (_exe, args, opts) => {
    assert.equal(opts.env.NEON_DATABASE_URL, undefined);
    assert.equal(opts.env.OPENAI_API_KEY, undefined);
    assert.equal(opts.env.META_API_KEY, undefined);
    assert.ok(!args.some(a => a.includes("fixture-")));
    if (args[1] === "deployments") { calls.push("history"); return {status:0, stdout:JSON.stringify([{id:"old",created_on:"2026-01-01",versions:[{version_id:prior,percentage:100}]}])}; }
    assert.equal(args[1], "deploy");
    calls.push("deploy");
    const path = args.at(-1);
    assert.equal(args.at(-2), "--secrets-file");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    const secrets = JSON.parse(readFileSync(path,"utf8"));
    assert.equal(secrets.NEON_DATABASE_URL, env.NEON_DATABASE_URL);
    if (environment === "production") { assert.equal(secrets.META_API_KEY, env.META_API_KEY); assert.equal(secrets.OPENAI_API_KEY, env.OPENAI_API_KEY); assert.equal(secrets.COPILOT_ENABLED,"true"); }
    else assert.deepEqual(Object.keys(secrets),["NEON_DATABASE_URL"]);
    assert.equal(JSON.parse(readFileSync(join(cwd,`.release-state/${environment}-previous.json`))).versionId, prior);
    return { status: 0, stdout: "Current Version ID: 22222222-2222-2222-2222-222222222222" };
  };
  return { cwd, tempRoot, env, calls, qualify, verify, run };
}
for (const environment of ["production", "staging"]) test(`${environment}: qualify, record rollback, verify, deploy once with same-version secrets`, async t => {
  const f = await fixture(t,environment);
  await publishQualifiedWorker(f);
  assert.deepEqual(f.calls,["qualify","history","verify","deploy"]);
  assert.deepEqual(await readdir(f.tempRoot),[]);
  assert.deepEqual(await readdir(join(f.cwd,"dist")),["server"]);
});
test("qualification failure never deploys", async t => {
  const f = await fixture(t);
  await assert.rejects(publishQualifiedWorker({...f, qualify:async()=>{throw new Error("secret");}}), /^Error: Finder reader qualification failed$/);
  assert.deepEqual(f.calls,[]);
  assert.deepEqual(await readdir(f.tempRoot),[]);
});
test("candidate mismatch never deploys; rollback record is available", async t => {
  const f = await fixture(t);
  await assert.rejects(publishQualifiedWorker({...f, verify:async()=>{throw new Error("mismatch");}}), /mismatch/);
  assert.deepEqual(f.calls,["qualify","history"]);
  assert.deepEqual(await readdir(f.tempRoot),[]);
});
test("deployment failure removes temporary secrets and does not expose raw API output", async t => {
  const f = await fixture(t);
  const run = (...args) => { const result = f.run(...args); return args[1][1] === "deploy" ? { status:1, stderr:"secret fixture-db-secret [code: 10215]" } : result; };
  await assert.rejects(publishQualifiedWorker({...f,run}), /^Error: Qualified Worker deployment failed: exit=1, Cloudflare API code\(s\)=10215$/);
  assert.deepEqual(await readdir(f.tempRoot),[]);
  assert.equal(safeFailure({status:1, stderr:"private-token"}),"exit=1");
});
test("production missing Copilot configuration fails before credential qualification", async t => {
  const f = await fixture(t); delete f.env.META_API_KEY;
  await assert.rejects(publishQualifiedWorker(f), /credentials\/configuration missing/);
  assert.deepEqual(f.calls,[]);
});
