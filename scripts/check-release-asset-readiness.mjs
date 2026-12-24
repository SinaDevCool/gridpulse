import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// The bare Operations URL intentionally returns a 307 to this canonical
// scenario route. Probe the actual document, not the redirect response.
// Keep manual redirects so an unexpected destination cannot pass readiness.
const routes = [
  "/operations?view=overview&window=today&mode=scenario",
  "/power-finder",
  "/portfolio",
];
const retryable = new Set([404, 502, 503, 504]);

export function candidateAssets(manifest, sha) {
  if (!/^[a-f0-9]{40}$/.test(sha) || manifest.version !== 1 || manifest.sha !== sha)
    throw new Error("Readiness requires the exact sealed candidate");
  const assets = Object.entries(manifest.files ?? {})
    .filter(([name]) => /^client\/assets\/[^/]+\.(?:js|css)$/.test(name))
    .map(([name, digest]) => {
      if (!/^[a-f0-9]{64}$/.test(digest) || !/^client\/assets\/[\w.-]+\.(?:js|css)$/.test(name))
        throw new Error("Invalid candidate asset entry");
      return { path: "/" + name.slice("client/".length), digest };
    });
  if (!assets.some(({ path }) => path.endsWith(".js")) ||
      !assets.some(({ path }) => path.endsWith(".css")))
    throw new Error("Candidate JavaScript and CSS assets are required");
  return assets;
}

// This is a bounded deploy-only readiness gate, not a way to ignore failing smoke
// tests. It checks the actual public hostname and the exact sealed artifact bytes.
export async function awaitReleaseAssets({
  baseUrl, sha, manifest, fetcher = fetch, now = Date.now, sleep = delay,
  timeoutMs = 120_000, requestTimeoutMs = 15_000, pollMs = 4_000, concurrency = 8,
}) {
  const origin = new URL(baseUrl).origin;
  const assets = candidateAssets(manifest, sha);
  const deadline = now() + timeoutMs;
  const pending = new Map(assets.map((asset) => [asset.path, asset]));
  const attempts = new Map();
  let round = 0;
  let previousProblems = [];
  async function get(path, digest) {
    const remaining = deadline - now();
    if (remaining <= 0) return "deadline";
    attempts.set(path, (attempts.get(path) ?? 0) + 1);
    let response, body;
    try {
      response = await fetcher(origin + path, {
        cache: "no-store",
        redirect: "manual",
        signal: AbortSignal.timeout(Math.max(1, Math.min(requestTimeoutMs, remaining))),
      });
      if (retryable.has(response.status)) {
        await response.body?.cancel().catch(() => undefined);
        return "HTTP " + response.status;
      }
      if (response.status !== 200) throw new Error("HTTP " + response.status);
    } catch (error) {
      // Only fetch-level transport errors and bounded request timeouts may settle.
      if (error instanceof TypeError || ["AbortError", "TimeoutError"].includes(error.name))
        return error.name;
      throw new Error(path + ": " + error.message);
    }
    const type = (response.headers.get("content-type") ?? "").toLowerCase();
    if (digest && !(path.endsWith(".css") ? type.includes("text/css") : /javascript|ecmascript/.test(type)))
      throw new Error(path + ": unexpected asset content type " + type);
    if (!digest && !type.includes("text/html"))
      throw new Error(path + ": unexpected document content type " + type);
    try {
      body = digest ? await response.arrayBuffer() : await response.text();
    } catch (error) {
      if (error instanceof TypeError || ["AbortError", "TimeoutError"].includes(error.name))
        return error.name;
      throw error;
    }
    if (digest) {
      if (sha256(Buffer.from(body)) !== digest) throw new Error(path + ": candidate asset digest mismatch");
    } else if (!body.includes(`name="gridpulse-build" content="${sha}"`)) {
      return "different build";
    }
    return null;
  }

  while (now() < deadline) {
    round++;
    const pages = await Promise.all(routes.map(async (path) => [path, await get(path)]));
    const pageProblems = pages.filter(([, problem]) => problem);
    if (!pageProblems.length) {
      const queue = [...pending.values()];
      let next = 0;
      const assetProblems = [];
      await Promise.all(Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
        while (next < queue.length) {
          const asset = queue[next++];
          const problem = await get(asset.path, asset.digest);
          if (problem) assetProblems.push([asset.path, problem]);
          else pending.delete(asset.path);
        }
      }));
      previousProblems = assetProblems;
      if (!pending.size) {
        const finalPages = await Promise.all(routes.map(async (path) => [path, await get(path)]));
        previousProblems = finalPages.filter(([, problem]) => problem);
        if (!previousProblems.length && now() <= deadline)
          return { status: "pass", sha, asset_count: assets.length, rounds: round,
            retried: [...attempts].filter(([path, count]) => path.startsWith("/assets/") && count > 1)
              .map(([path, count]) => ({ path, attempts: count })) };
      }
    } else {
      previousProblems = pageProblems;
    }
    const remaining = deadline - now();
    if (remaining <= 0) break;
    await sleep(Math.min(pollMs, remaining));
  }
  throw new Error("Release assets not ready before deadline: " +
    JSON.stringify({ pending: pending.size, problems: previousProblems.slice(0, 20) }));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const manifest = JSON.parse(await readFile("dist/.ci-candidate.json", "utf8"));
    const report = await awaitReleaseAssets({
      baseUrl: process.env.GRIDPULSE_HEALTH_BASE_URL,
      sha: process.env.GITHUB_SHA, manifest,
    });
    console.log(JSON.stringify(report, null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
