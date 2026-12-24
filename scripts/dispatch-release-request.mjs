import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { validateStagingRun } from "./release-guard.mjs";

const REPO = "SinaDevCool/gridpulse";
const REPO_ID = 1304610402;
const OWNER_ID = 166610239;
const SHA = /^[a-f0-9]{40}$/;
const WORKFLOWS = { staging: "deploy-staging.yml", production: "deploy-cloudflare.yml" };

export function validateRequest(event, env) {
  assert.equal(env.GITHUB_EVENT_NAME, "issue_comment", "Wrong event");
  assert.equal(env.GITHUB_REPOSITORY, REPO, "Wrong repository");
  assert.equal(event.repository?.id, REPO_ID, "Wrong repository ID");
  assert.equal(event.repository?.full_name, REPO, "Wrong event repository");
  assert.equal(env.GITHUB_ACTOR_ID, String(OWNER_ID), "Only the repository owner can request releases");
  assert.equal(event.sender?.id, OWNER_ID, "Wrong sender");
  assert.equal(event.comment?.user?.id, OWNER_ID, "Wrong comment author");
  assert.equal(env.GITHUB_RUN_ATTEMPT, "1", "Post a new request rather than rerunning this job");
  assert.equal(env.GITHUB_REF, "refs/heads/main", "Use trusted main");
  assert.ok(event.issue?.pull_request && event.issue.state === "closed", "A closed PR is required");
  assert.ok(Number.isSafeInteger(event.issue.number) && event.issue.number > 0, "Invalid PR number");
  assert.equal(event.action, "created", "Only new comments can request a release");
  const match = /^\/gridpulse-release (staging|production) ([a-f0-9]{40})(?: ([1-9][0-9]{0,18}))?$/.exec(event.comment.body ?? "");
  assert.ok(match && match[0] === event.comment.body, "Use the exact release command without extra text");
  const [, environment, sha, stageId] = match;
  assert.equal(Boolean(stageId), environment === "production", "Only production requires a staging run ID");
  assert.equal(env.GITHUB_SHA, sha, "Request must name the exact current main commit");
  return { environment, sha, stageId, pr: event.issue.number };
}

export async function dispatchRelease(event, env = process.env, request = fetch) {
  const { environment, sha, stageId, pr } = validateRequest(event, env);
  assert.ok(env.GH_TOKEN, "Missing short-lived GitHub workflow token");
  const base = `https://api.github.com/repos/${REPO}`;
  const api = async (path, body) => {
    const response = await request(`${base}${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        Authorization: `Bearer ${env.GH_TOKEN}`,
        Accept: "application/vnd.github+json",
        "Content-Type": "application/json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15000),
    });
    assert.ok(response.ok, `GitHub returned HTTP ${response.status} for release request; check Actions before retrying`);
    if (body === undefined) return response.json();
  };
  const merged = await api(`/pulls/${pr}`);
  assert.equal(merged.merged, true, "PR must have been merged");
  assert.equal(merged.base?.ref, "main", "PR must target main");
  assert.equal(merged.base?.repo?.id, REPO_ID, "PR must target this repository");
  assert.equal(merged.merge_commit_sha, sha, "Request must be attached to the PR that produced this SHA");
  const checkHead = async () => {
    const ref = await api("/git/ref/heads/main");
    assert.ok(SHA.test(ref.object?.sha ?? ""), "Cannot verify main");
    assert.equal(ref.object.sha, sha, "Main has changed; request the newer reviewed PR instead");
  };
  await checkHead();
  if (environment === "production") {
    const stage = await api(`/actions/runs/${stageId}`);
    validateStagingRun(stage, sha, REPO);
    const jobs = await api(`/actions/runs/${stageId}/jobs?filter=latest&per_page=100`);
    assert.ok(jobs.total_count <= jobs.jobs.length, "Incomplete staging job list");
    assert.ok(jobs.jobs.some(job => job.name === "publish" && job.status === "completed" && job.conclusion === "success"), "Staging publication must have succeeded");
  }
  const workflow = WORKFLOWS[environment];
  const existing = await api(`/actions/workflows/${workflow}/runs?branch=main&event=workflow_dispatch&head_sha=${sha}&per_page=100`);
  assert.ok(Array.isArray(existing.workflow_runs) && existing.total_count <= existing.workflow_runs.length, "Incomplete run history; refusing duplicate");
  const duplicate = existing.workflow_runs.find(run => run.head_sha === sha && (run.status !== "completed" || run.conclusion === "success"));
  if (duplicate) {
    console.log(`Release already requested or successful: ${duplicate.id}`);
    return { dispatched: false, runId: duplicate.id };
  }
  await checkHead();
  const inputs = { change_reference: `PR #${pr} reviewed release request`, expected_sha: sha };
  if (stageId) inputs.staging_run_id = stageId;
  await api(`/actions/workflows/${workflow}/dispatches`, { ref: "main", inputs });
  console.log(`Requested ${environment} for ${sha}. Existing release checks and environment approvals remain required.`);
  return { dispatched: true };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await dispatchRelease(JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8")));
}
