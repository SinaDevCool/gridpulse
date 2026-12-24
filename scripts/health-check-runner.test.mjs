import test from "node:test";
import assert from "node:assert/strict";
import { runHealthCheck, runHealthChecks } from "./health-check-runner.mjs";
import { productionHealthChecks, checkProductionHealth } from "./check-production-health.mjs";

const checks = productionHealthChecks("https://example.test", 100);
const tile = checks.find(check => check.name === "public-grid-vector-tile");
const registry = checks.find(check => check.name === "public-registry-vector-tile");
const response = (status = 200, bytes = 120, contentType = "application/vnd.mapbox-vector-tile") =>
  new Response(new Uint8Array(bytes), { status, headers: { "content-type": contentType } });
const network = code => new TypeError("fetch failed", { cause: Object.assign(new Error(code), { code }) });
function fixture(...sequence) {
  const calls = [], delays = [];
  return {
    calls, delays,
    fetchImpl: async (url, options) => {
      calls.push({ url, options });
      const value = sequence.shift();
      if (value instanceof Error) throw value;
      assert.ok(value, "unexpected fetch");
      return value;
    },
    delay: async ms => { delays.push(ms); },
  };
}

test("first pass keeps old gate status and compact timing", async () => {
  const f = fixture(response());
  const r = await runHealthCheck(tile, f);
  assert.equal(r.status, "pass");
  assert.equal(r.outcome, "first_attempt_pass");
  assert.equal(r.http_status, 200);
  assert.equal(r.attempts, undefined);
  assert.ok(r.elapsed_ms >= 0);
  assert.deepEqual(f.delays, []);
});

test("exact public tile 502 then 503 recovers, same deadline, original error and statuses preserved", async () => {
  const f = fixture(response(502), response(503), response());
  const r = await runHealthCheck(tile, f);
  assert.equal(r.status, "pass");
  assert.equal(r.outcome, "recovered");
  assert.equal(r.original_http_status, 502);
  assert.match(r.original_error, /received 502/);
  assert.deepEqual(r.attempts.map(a => a.http_status), [502, 503, 200]);
  assert.deepEqual(f.delays, [1000, 2000]);
  assert.equal(f.calls[0].options.signal, f.calls[1].options.signal);
  assert.equal(f.calls[1].options.signal, f.calls[2].options.signal);
});

test("persistent 502/503/504 remains failing after exactly two retries", async () => {
  const f = fixture(response(502), response(503), response(504));
  const r = await runHealthCheck(registry, f);
  assert.equal(r.status, "fail");
  assert.equal(r.http_status, 504);
  assert.equal(r.original_http_status, 502);
  assert.match(r.error, /received 504/);
  assert.deepEqual(f.delays, [1000, 2000]);
  assert.equal(f.calls.length, 3);
});

test("only explicit pre-response connection transient is retryable; generic DNS, TLS and TypeError are terminal", async () => {
  for (const code of ["ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"]) {
    const f = fixture(network(code), response());
    const r = await runHealthCheck(tile, f);
    assert.equal(r.outcome, "recovered");
    assert.equal(r.attempts[0].network_error_code, code);
    assert.deepEqual(f.delays, [1000]);
  }
  for (const error of [network("ENOTFOUND"), network("CERT_HAS_EXPIRED"), new TypeError("unknown")]) {
    const f = fixture(error, response());
    const r = await runHealthCheck(tile, f);
    assert.equal(r.status, "fail");
    assert.equal(f.calls.length, 1);
  }
});

test("nontransient HTTP status, wrong content type, empty or invalid body fail immediately", async () => {
  for (const invalid of [response(401), response(403), response(404), response(429), response(500),
    response(200, 150, "text/html"), response(200, 0), response(200, 99),
    { status: 200, headers: new Headers({ "content-type": "application/vnd.mapbox-vector-tile" }),
      arrayBuffer: async () => { throw network("UND_ERR_SOCKET"); } }]) {
    const f = fixture(invalid, response());
    const r = await runHealthCheck(tile, f);
    assert.equal(r.status, "fail");
    assert.equal(r.attempts[0].retryable, false);
    assert.equal(f.calls.length, 1);
    assert.deepEqual(f.delays, []);
  }
});

test("a semantic failure after transient status does not retry and is still fatal", async () => {
  const f = fixture(response(502), response(200, 0), response());
  const r = await runHealthCheck(tile, f);
  assert.equal(r.status, "fail");
  assert.equal(r.original_http_status, 502);
  assert.equal(r.http_status, 200);
  assert.match(r.error, /empty/);
  assert.equal(f.calls.length, 2);
});

test("non-tile probes and POST never retry even if retry flag is inherited", async () => {
  for (const check of [
    checks.find(check => check.name === "public-home"),
    checks.find(check => check.name === "experimental-scenario-api-disabled"),
    { ...tile, options: { method: "POST" } },
    { ...tile, headers: { Authorization: "fixture" } },
    { ...tile, url: "https://example.test/api/private" },
  ]) {
    const f = fixture(response(502), response());
    const r = await runHealthCheck({ ...check, retryTransientTileGet: true }, f);
    assert.equal(r.status, "fail");
    assert.equal(f.calls.length, 1);
  }
});

test("caller cancellation before fetch or during delay never resubmits", async () => {
  const before = new AbortController();
  before.abort(new Error("cancelled"));
  const f = fixture(response());
  const r = await runHealthCheck(tile, { ...f, callerSignal: before.signal });
  assert.equal(r.status, "fail");
  assert.equal(f.calls.length, 0);
  const mid = new AbortController();
  const g = fixture(response(502), response());
  const stopped = await runHealthCheck(tile, { ...g, callerSignal: mid.signal,
    delay: async () => mid.abort(new Error("cancelled")) });
  assert.equal(stopped.status, "fail");
  assert.match(stopped.retry_interrupted, /cancelled/);
  assert.equal(stopped.original_http_status, 502);
  assert.equal(g.calls.length, 1);
});

test("one deadline includes retry delay and failure does not resubmit", async () => {
  const f = fixture(response(502), response());
  // Native timer must stay referenced so AbortSignal.timeout is observable in node --test.
  const result = await runHealthCheck({ ...tile, timeoutMs: 20 }, { fetchImpl: f.fetchImpl });
  assert.equal(result.status, "fail");
  assert.match(result.retry_interrupted, /aborted/);
  assert.equal(f.calls.length, 1);
});

test("strict aggregate status: recovered probe stays visible but any exhausted check fails gate", async () => {
  const f = fixture(response(502), response(), response(504), response(503), response(502));
  const r = await runHealthChecks([tile, registry], f);
  assert.equal(r.status, "fail");
  assert.equal(r.degraded, true);
  assert.equal(r.recovered_checks, 1);
  assert.deepEqual(r.checks.map(check => check.outcome), ["recovered", "failed"]);
});

test("actual production entrypoint retains checks; inject deterministic valid responses and one transient tile error", async () => {
  const names = productionHealthChecks("https://gridpulseinsights.com", 100);
  const seq = names.map(c => {
    if (c.name === "public-grid-vector-tile" || c.name === "public-registry-vector-tile")
      return response(200, 5000);
    if (c.name === "public-power-finder")
      return new Response("Power Finder", { headers: {
        "content-security-policy": "connect-src https://x.supabase.co", "strict-transport-security": "x",
        "referrer-policy": "x", "permissions-policy": "x", "x-content-type-options": "x" } });
    if (c.name === "public-operations")
      return new Response("Power Operations Scenario assessment—not live control Read-only assessment · no physical commands Live control unavailable");
    if (c.name === "methodology") return new Response("See how mapped evidence becomes a governed capacity decision");
    if (c.name === "release-a-synthetic-methodology") return Response.json({ evidence_status: "synthetic", not_for_connection_decision: true });
    if (c.name === "release-b-network-methodology") return Response.json({ evidence_status: "synthetic",
      validation_status: "unvalidated_reference_model", not_for_connection_decision: true });
    if (c.name === "experimental-scenario-api-disabled") return Response.json({ validatedStudyAvailable: false,
      error: "disabled for the public MVP" }, { status: 404 });
    if (c.name === "public-finder-viewport") return Response.json({ metadata: {
      available_kinds: ["node", "line", "industrial_site", "generation_asset", "storage_asset"] }, features: [{}] });
    if (c.name === "accepted-screening-release") return Response.json({ metadata: { record_count: 668,
      evidence_boundary: "Open mapping", parser_version: "osm-geojson-v2-voltage-units" }, features: [] });
    const text = c.name === "anonymous-site-pipeline" ? "Sites" :
      c.name === "anonymous-decision-review" ? "Decision Review" :
      c.name === "invalid-finder-query-safe" ? "Power Finder" : "";
    const res = new Response(text, { status: c.expectedStatus });
    if (c.name === "dormant-planner-redirect" || c.name === "dormant-reports-redirect")
      Object.defineProperty(res, "url", { value: "https://gridpulseinsights.com" +
        (c.name === "dormant-planner-redirect" ? "/power-finder" : "/portfolio") });
    return res;
  });
  seq.splice(names.findIndex(c => c.name === tile.name), 0, response(502));
  const f = fixture(...seq);
  const report = await checkProductionHealth(f);
  assert.equal(report.status, "pass");
  assert.equal(report.degraded, true);
  assert.equal(report.recovered_checks, 1);
  assert.equal(report.checks.length, names.length);
  assert.deepEqual(report.checks.map(item => item.name), names.map(item => item.name));
});
