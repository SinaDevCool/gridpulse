import test from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { awaitReleaseAssets, candidateAssets } from "./check-release-asset-readiness.mjs";

const sha = "a".repeat(40);
const digest = (x) => createHash("sha256").update(x).digest("hex");
const js = "export const example = 1;", css = "body{color:black}";
const manifest = { version: 1, sha, files: {
  "client/assets/main-123.js": digest(js),
  "client/assets/main-123.css": digest(css), "server/index.js": digest("private"),
}};
const html = (id = sha) => new Response(`<meta name="gridpulse-build" content="${id}">`, {
  headers: { "content-type": "text/html" },
});
const asset = (path) => path.endsWith(".css")
  ? new Response(css, { headers: { "content-type": "text/css" } })
  : new Response(js, { headers: { "content-type": "text/javascript" } });
function fixture(handler) {
  let time = 0;
  const calls = new Map();
  return { calls, options: {
    baseUrl: "https://example.test", sha, manifest, timeoutMs: 200, pollMs: 20,
    now: () => time, sleep: async (ms) => { time += ms; },
    fetcher: async (url, opts) => {
      assert.equal(opts.redirect, "manual");
      const parsed = new URL(url);
      const path = parsed.pathname + parsed.search;
      calls.set(path, (calls.get(path) ?? 0) + 1);
      const n = calls.get(path);
      return handler(path, n) ?? (path.startsWith("/assets/") ? asset(path) : html());
    },
  }};
}
test("checks candidate assets including lazy chunks and waits for transient 404", async () => {
  const { calls, options } = fixture((path, n) =>
    path.endsWith(".js") && n === 1 ? new Response(null, { status: 404 }) : undefined);
  const result = await awaitReleaseAssets(options);
  assert.equal(result.rounds, 2);
  assert.equal(result.asset_count, 2);
  assert.equal(calls.get("/assets/main-123.css"), 1);
  assert.deepEqual(result.retried, [{ path: "/assets/main-123.js", attempts: 2 }]);
});
test("waits for all page identities before requesting assets", async () => {
  const { calls, options } = fixture((path, n) =>
    path === "/power-finder" && n === 1 ? html("b".repeat(40)) : undefined);
  assert.equal((await awaitReleaseAssets(options)).rounds, 2);
  assert.equal(calls.get("/assets/main-123.js"), 1);
});
test("persistent missing asset fails within the bounded deadline", async () => {
  const { options } = fixture((path) =>
    path.endsWith(".js") ? new Response(null, { status: 404 }) : undefined);
  await assert.rejects(awaitReleaseAssets(options), /deadline.*HTTP 404/);
});
test("wrong asset bytes, type and permission failures are never tolerated", async () => {
  for (const [response, expected] of [
    [() => new Response("wrong", { headers: { "content-type": "text/javascript" } }), /digest mismatch/],
    [() => new Response(js, { headers: { "content-type": "text/html" } }), /content type/],
    [() => new Response(null, { status: 403 }), /HTTP 403/],
  ]) {
    const { options } = fixture((path) => path.endsWith(".js") ? response() : undefined);
    await assert.rejects(awaitReleaseAssets(options), expected);
  }
});
test("rejects unrelated or incomplete sealed manifest", () => {
  assert.throws(() => candidateAssets(manifest, "b".repeat(40)), /exact sealed/);
  assert.throws(() => candidateAssets({ ...manifest, files: {} }, sha), /required/);
});

test("uses canonical Operations document rather than its intentional 307 redirect", async () => {
  const { calls, options } = fixture((path) =>
    path === "/operations" ? new Response(null, { status: 307, headers: {
      location: "/operations?view=overview&window=today&mode=scenario",
    } }) : undefined);
  assert.equal((await awaitReleaseAssets(options)).status, "pass");
  assert.equal(calls.has("/operations"), false);
  assert.equal(calls.get("/operations?view=overview&window=today&mode=scenario"), 2);
});

test("unexpected document and asset redirects remain blocking", async () => {
  for (const target of ["/power-finder", "/assets/main-123.js"]) {
    const { options } = fixture((path) => path === target
      ? new Response(null, { status: 307, headers: { location: "https://unexpected.test/" } })
      : undefined);
    await assert.rejects(awaitReleaseAssets(options), /HTTP 307/);
  }
});
