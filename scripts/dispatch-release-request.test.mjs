import test from "node:test";
import assert from "node:assert/strict";
import { dispatchRelease, validateRequest } from "./dispatch-release-request.mjs";
import { validateExpectedReleaseSha, readReleaseFreeze } from "./release-guard.mjs";
const sha = "a".repeat(40);
const repo = "SinaDevCool/gridpulse";
const eid = 1304610402;
const uid = 166610239;
const env = { GITHUB_EVENT_NAME: "issue_comment", GITHUB_REPOSITORY: repo, GITHUB_ACTOR_ID: String(uid), GITHUB_RUN_ATTEMPT: "1", GITHUB_REF: "refs/heads/main", GITHUB_SHA: sha, GH_TOKEN: "test-only" };
const event = (body = `/gridpulse-release staging ${sha}`) => ({ action: "created", repository: { id: eid, full_name: repo }, sender: { id: uid }, comment: { user: { id: uid }, body }, issue: { number: 106, state: "closed", pull_request: {} } });
const stage = { repository: { full_name: repo }, path: ".github/workflows/deploy-staging.yml", head_sha: sha, head_branch: "main", event: "workflow_dispatch", status: "completed", conclusion: "success" };
function fixture({ pr = {}, ref = sha, staging = {}, jobs = [{ name: "publish", status: "completed", conclusion: "success" }], runs = [], total = runs.length, dispatchStatus = 204, changedHead = false } = {}) {
  const requests = []; let heads = 0;
  const request = async (url, opts) => {
    const path = url.split(`/repos/${repo}`)[1]; requests.push({ path, method: opts.method, body: opts.body ? JSON.parse(opts.body) : undefined });
    assert.ok(opts.headers.Authorization === "Bearer test-only");
    let body; let status = 200;
    if (path === "/pulls/106") body = { merged: true, base: { ref: "main", repo: { id: eid } }, merge_commit_sha: sha, ...pr };
    else if (path === "/git/ref/heads/main") { heads++; body = { object: { sha: changedHead && heads > 1 ? "b".repeat(40) : ref } }; }
    else if (path === "/actions/runs/123") body = { ...stage, ...staging };
    else if (path.startsWith("/actions/runs/123/jobs?")) body = { total_count: jobs.length, jobs };
    else if (path.endsWith("/dispatches")) status = dispatchStatus;
    else if (path.includes("/runs?")) body = { total_count: total, workflow_runs: runs };
    else throw new Error(`unexpected API call ${path}`);
    return { ok: status < 300, status, json: async () => body };
  };
  return { request, requests };
}
const writes = f => f.requests.filter(r => r.method === "POST");
test("owner-only merged-PR command with pinned SHA", () => {
  assert.equal(validateRequest(event(), env).sha, sha);
  const bad = [
    { ...event(), sender: { id: 1 } }, { ...event(), repository: { id: 2, full_name: repo } },
    { ...event(), comment: { user: { id: 1 }, body: event().comment.body } },
    { ...event(), issue: { number: 106, state: "open", pull_request: {} } },
    { ...event(), issue: { number: 106, state: "closed" } },
    { ...event(), action: "edited" }, event(`/gridpulse-release staging ${sha}\n`),
    event(`/gridpulse-release staging ${sha} 123`), event(`/gridpulse-release production ${sha}`),
    event(`/gridpulse-release staging ${"b".repeat(40)}`), event(`/gridpulse-release staging ${sha}; echo x`),
  ];
  for (const e of bad) assert.throws(() => validateRequest(e, env));
  for (const e of [{ GITHUB_RUN_ATTEMPT: "2" }, { GITHUB_REF: "refs/heads/feature" }, { GITHUB_ACTOR_ID: "9" }, { GITHUB_REPOSITORY: "other/repo" }]) assert.throws(() => validateRequest(event(), { ...env, ...e }));
});
test("staging dispatch sends only exact workflow, pinned source and reference", async () => {
  const f = fixture(); assert.deepEqual(await dispatchRelease(event(), env, f.request), { dispatched: true });
  assert.deepEqual(writes(f), [{ method: "POST", path: "/actions/workflows/deploy-staging.yml/dispatches", body: { ref: "main", inputs: { change_reference: "PR #106 reviewed release request", expected_sha: sha } } }]);
});
test("production requires exact successful staging including successful publish", async () => {
  const cmd = event(`/gridpulse-release production ${sha} 123`);
  const f = fixture(); await dispatchRelease(cmd, env, f.request);
  assert.equal(writes(f)[0].path, "/actions/workflows/deploy-cloudflare.yml/dispatches");
  assert.equal(writes(f)[0].body.inputs.staging_run_id, "123");
  for (const options of [{ staging: { conclusion: "failure" } }, { staging: { head_sha: "b".repeat(40) } }, { staging: { event: "issue_comment" } }, { jobs: [{ name: "publish", status: "completed", conclusion: "skipped" }] }]) {
    const g = fixture(options); await assert.rejects(dispatchRelease(cmd, env, g.request)); assert.equal(writes(g).length, 0);
  }
});
test("no writes on stale, unrelated, unmerged, incomplete evidence or raced main", async () => {
  for (const options of [{ pr: { merged: false } }, { pr: { merge_commit_sha: "b".repeat(40) } }, { ref: "b".repeat(40) }, { changedHead: true }, { total: 1 }]) {
    const f = fixture(options); await assert.rejects(dispatchRelease(event(), env, f.request)); assert.equal(writes(f).length, 0);
  }
});
test("duplicate active/successful requests are skipped; failed prior release can be retried explicitly", async () => {
  for (const prior of [{ status: "queued" }, { status: "waiting" }, { status: "completed", conclusion: "success" }]) {
    const f = fixture({ runs: [{ ...prior, head_sha: sha, id: 444 }] });
    assert.deepEqual(await dispatchRelease(event(), env, f.request), { dispatched: false, runId: 444 }); assert.equal(writes(f).length, 0);
  }
  const failed = fixture({ runs: [{ head_sha: sha, status: "completed", conclusion: "failure" }] });
  await dispatchRelease(event(), env, failed.request); assert.equal(writes(failed).length, 1);
  const denied = fixture({ dispatchStatus: 403 }); await assert.rejects(dispatchRelease(event(), env, denied.request)); assert.equal(writes(denied).length, 1);
});
test("automated exact SHA required when provided and existing manual dispatch retained", () => {
  validateExpectedReleaseSha(undefined, sha); validateExpectedReleaseSha("", sha); validateExpectedReleaseSha(sha, sha);
  assert.throws(() => validateExpectedReleaseSha("abc", sha)); assert.throws(() => validateExpectedReleaseSha(sha, "b".repeat(40)));
});
test("live freeze lookup reads only a recognized environment", async () => {
  let calls = 0; const req = async (url, opts) => { calls++; assert.equal(url, `https://api.github.com/repos/${repo}/environments/production/variables/DEPLOYMENT_FREEZE`); assert.equal(opts.headers.Authorization, "Bearer test-only"); return { ok: true, json: async () => ({ value: "false" }) }; };
  assert.equal(await readReleaseFreeze({ repo, token: "test-only", environment: "production" }, req), "false");
  await assert.rejects(readReleaseFreeze({ repo, token: "test-only", environment: "other" }, req)); assert.equal(calls, 1);
});
