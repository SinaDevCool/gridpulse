import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import release from "../../deployment/neon-finder/release.json" with { type: "json" };
import targets from "../../deployment/neon-finder/targets.json" with { type: "json" };
import { handlePublicPowerFinderTileRequest } from "./public-power-finder-api";
import { decodeTileBytes, tileCachePolicy } from "./finder-tile-cache";

const query = vi.hoisted(() => vi.fn());
vi.mock("@neondatabase/serverless", () => ({ neon: () => ({ query }) }));
const releaseToken = `${release.id}:${release.manifestSha256}`;
const tileUrl = "https://gridpulseinsights.com/api/power-finder/tile/8/137/84";
const qualified = (environment: "production" | "staging" = "production") => ({
  PUBLIC_FINDER_PROVIDER: "neon",
  PUBLIC_FINDER_ENVIRONMENT: environment,
  NEON_FINDER_HOST: targets[environment].pooledHost,
  NEON_DATABASE_URL: `postgresql://gridpulse_finder_reader:fixture@${targets[environment].pooledHost}/gridpulse?sslmode=require`,
  FINDER_DATA_RELEASE: release.id,
  FINDER_DATA_SHA256: release.manifestSha256,
});
const supabase = { PUBLIC_FINDER_PROVIDER: "supabase", SUPABASE_URL: "https://example.supabase.co", SUPABASE_PUBLISHABLE_KEY: "fixture" };
function tileRequest(search: Record<string, string> = {}, pin = true, url = tileUrl) {
  const request = new URL(url);
  if (pin) request.searchParams.set("release", releaseToken);
  for (const [k,v] of Object.entries(search)) request.searchParams.set(k,v);
  return new Request(request);
}

/** Minimal deterministic cache semantics: per-key bytes with stored max-age.
 * Simulates the Worker Cache API without any real origin or clock dependency. */
function memoryCache() {
  let now = 0;
  const entries = new Map<string,{ response: Response; expires: number }>();
  const match = vi.fn(async (request: Request) => {
    const hit = entries.get(request.url);
    return hit && hit.expires > now ? hit.response.clone() : undefined;
  });
  const put = vi.fn(async (request: Request, response: Response) => {
    const seconds = Number(response.headers.get("cache-control")?.match(/max-age=(\d+)/)?.[1]);
    expect(seconds).toBeGreaterThan(0);
    entries.set(request.url, { response: response.clone(), expires: now + seconds * 1000 });
  });
  vi.stubGlobal("caches", { default: { match, put } });
  return { match, put, entries, advance: (seconds: number) => { now += seconds * 1000; } };
}

beforeEach(() => query.mockReset().mockResolvedValue([{ payload: "1A02ff00" }]));
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); });
describe("published vector tile cache policy", () => {
  it.each(["grid","registry"])("uses a 24h internal TTL for qualified pinned %s without extending browser TTL", async content => {
    const cache = memoryCache();
    const env = qualified();
    const request = tileRequest({content});
    const first = await handlePublicPowerFinderTileRequest(request, env);
    expect(first?.status).toBe(200);
    expect(first?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(first?.headers.get("x-gridpulse-cache")).toBe("MISS");
    expect(first?.headers.get("x-gridpulse-tile-cache-ttl")).toBe("86400");
    expect(Array.from(new Uint8Array(await first!.arrayBuffer()))).toEqual([26,2,255,0]);
    const [key,stored] = cache.put.mock.calls[0];
    const params = new URL(key.url).searchParams;
    expect(params.get("release")).toBe("finder-evidence-v4");
    expect(params.get("provider")).toContain(`neon:production:${releaseToken}`);
    expect(params.get("content")).toBe(content);
    expect(params.get("pinned")).toBe("true");
    expect(params.get("encoding")).toBe("mvt-identity");
    expect(stored.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(query.mock.calls[0][1].slice(-2)).toEqual([release.id,release.manifestSha256]);
    cache.advance(301);
    let response = await handlePublicPowerFinderTileRequest(request, env);
    expect(response?.headers.get("x-gridpulse-cache")).toBe("HIT");
    expect(response?.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    expect(response?.headers.get("server-timing")).toBeNull();
    expect(Array.from(new Uint8Array(await response!.arrayBuffer()))).toEqual([26,2,255,0]);
    cache.advance(86_098);
    response = await handlePublicPowerFinderTileRequest(request, env);
    expect(response?.headers.get("x-gridpulse-cache")).toBe("HIT");
    expect(query).toHaveBeenCalledTimes(1);
    cache.advance(2);
    response = await handlePublicPowerFinderTileRequest(request, env);
    expect(response?.headers.get("x-gridpulse-cache")).toBe("MISS");
    expect(query).toHaveBeenCalledTimes(2);
  });

  it("partitions environment, provider, encoding, coordinates, parameters and pin policy", async () => {
    const cache = memoryCache();
    const origin = vi.fn().mockImplementation(() => Promise.resolve(Response.json("\\x1a02")));
    vi.stubGlobal("fetch",origin);
    const requests = [
      { request:tileRequest({content:"grid"}),env:qualified() },
      { request:tileRequest({content:"grid", generation:"false"}),env:qualified() },
      { request:tileRequest({content:"grid", storage:"false"}),env:qualified() },
      { request:tileRequest({content:"registry"}),env:qualified() },
      { request:tileRequest({content:"grid"}),env:qualified("staging") },
      { request:tileRequest({content:"grid"}),env:supabase },
      { request:tileRequest({content:"grid"},false),env:qualified() },
      { request:tileRequest({content:"grid"},true,tileUrl.replace("/137/84","/138/84")),env:qualified() },
    ];
    for (const {request,env} of requests) {
      expect((await handlePublicPowerFinderTileRequest(request,env))?.headers.get("x-gridpulse-cache")).toBe("MISS");
    }
    expect(new Set(cache.put.mock.calls.map(([key])=>key.url)).size).toBe(requests.length);
    for (const {request,env} of requests) {
      expect((await handlePublicPowerFinderTileRequest(request,env))?.headers.get("x-gridpulse-cache")).toBe("HIT");
    }
    const normalized = await handlePublicPowerFinderTileRequest(tileRequest({generation:"false"},true,tileUrl.replace("/137/84","/0137/084")),qualified());
    expect(normalized?.headers.get("x-gridpulse-cache")).toBe("HIT");
    expect(query).toHaveBeenCalledTimes(7);
    expect(origin).toHaveBeenCalledTimes(1);
  });

  it("leaves unpinned Neon and Supabase probes on the old 300s internal TTL", async () => {
    const cache=memoryCache();
    const origin=vi.fn().mockImplementation(()=>Promise.resolve(Response.json("\\x00")));
    vi.stubGlobal("fetch",origin);
    const unpinned=tileRequest({},false);
    for (const env of [qualified(),supabase]) {
      const first=await handlePublicPowerFinderTileRequest(unpinned,env);
      expect(first?.headers.get("x-gridpulse-tile-cache-ttl")).toBe("300");
      expect(cache.put.mock.calls.at(-1)?.[1].headers.get("cache-control")).toBe("public, max-age=300");
      expect((await handlePublicPowerFinderTileRequest(unpinned,env))?.headers.get("x-gridpulse-cache")).toBe("HIT");
      cache.advance(301);
      expect((await handlePublicPowerFinderTileRequest(unpinned,env))?.headers.get("x-gridpulse-cache")).toBe("MISS");
    }
    expect(query).toHaveBeenCalledTimes(2);
    expect(origin).toHaveBeenCalledTimes(2);
  });

  it("rejects obsolete release, changed digest, unqualified provider and rate-limit before cache or origin", async () => {
    const cache=memoryCache();
    const request=tileRequest();
    const env=qualified();
    expect((await handlePublicPowerFinderTileRequest(request,env))?.status).toBe(200);
    const hits=cache.match.mock.calls.length;
    const cases=[
      {request:tileRequest({release:"obsolete"}),env,status:409},
      {request:tileRequest({release:release.id+":"+"f".repeat(64)}),env:{...env,FINDER_DATA_SHA256:"f".repeat(64)},status:503},
      {request,env:{...env,NEON_DATABASE_URL:undefined},status:503},
      {request,env:{...env,PUBLIC_FINDER_PROVIDER:"disabled"},status:503},
      {request,env:{...env,PUBLIC_FINDER_RATE_LIMITER:{limit:vi.fn().mockResolvedValue({success:false})}},status:429},
    ];
    for(const entry of cases){
      const response=await handlePublicPowerFinderTileRequest(entry.request,entry.env);
      expect(response?.status).toBe(entry.status);
      expect(response?.headers.get("cache-control")).toBe("no-store");
    }
    expect(cache.match).toHaveBeenCalledTimes(hits);
    expect(query).toHaveBeenCalledTimes(1);
    const tile={z:8,x:137,y:84,registryOnly:false,includeGeneration:true,includeStorage:true};
    const old=tileCachePolicy(new URL(request.url),env,tile).key.url;
    const changed=tileCachePolicy(new URL(request.url),{...env,FINDER_DATA_SHA256:"f".repeat(64)},tile).key.url;
    expect(changed).not.toBe(old);
  });

  it("rejects malformed or unavailable origin bytes and never caches failures; empty tile is valid", async () => {
    const cache=memoryCache(), env=qualified(), request=tileRequest();
    for(const payload of ["not bytea","1","1a0","1x","0\n",null, { html:"<html>" }]){
      query.mockResolvedValueOnce([{payload}]);
      const response=await handlePublicPowerFinderTileRequest(request,env);
      expect(response?.status).toBe(502);
      expect(response?.headers.get("cache-control")).toBe("no-store");
    }
    query.mockResolvedValueOnce([]);
    expect((await handlePublicPowerFinderTileRequest(request,env))?.status).toBe(502);
    expect(cache.put).not.toHaveBeenCalled();
    query.mockResolvedValueOnce([{payload:""}]);
    const empty=await handlePublicPowerFinderTileRequest(request,env);
    expect(empty?.status).toBe(200);
    expect((await empty!.arrayBuffer()).byteLength).toBe(0);
    expect(cache.put).toHaveBeenCalledTimes(1);
    expect(Array.from(decodeTileBytes("\\x1A02ff00"))).toEqual([26,2,255,0]);
    for (const invalid of ["\\x1","\\x0\n","\\xzz","<html>",{}])
      expect(()=>decodeTileBytes(invalid)).toThrow("invalid bytea");
    const fallback=vi.fn().mockImplementation(()=>Promise.resolve(new Response("<html>",{status:200,headers:{"content-type":"text/html"}})));
    vi.stubGlobal("fetch",fallback);
    const response=await handlePublicPowerFinderTileRequest(request,supabase);
    expect(response?.status).toBe(502);
    expect(response?.headers.get("cache-control")).toBe("no-store");
    expect(cache.put).toHaveBeenCalledTimes(1);
  });

  it("does not turn a cache outage or corrupt cached representation into a tile failure or false success", async () => {
    const cache=memoryCache(), request=tileRequest(), env=qualified();
    cache.match.mockRejectedValueOnce(new Error("cache unavailable"));
    cache.put.mockRejectedValueOnce(new Error("cache write failed"));
    const first=await handlePublicPowerFinderTileRequest(request,env);
    expect(first?.status).toBe(200);
    expect(first?.headers.get("x-gridpulse-cache")).toBe("MISS");
    cache.match.mockResolvedValueOnce(new Response("<html>",{headers:{"content-type":"text/html"}}));
    cache.match.mockResolvedValueOnce(new Response("unavailable",{status:502,headers:{"content-type":"application/vnd.mapbox-vector-tile"}}));
    cache.match.mockResolvedValueOnce(new Response("wrong encoding",{headers:{"content-type":"application/vnd.mapbox-vector-tile","content-encoding":"gzip"}}));
    for(let i=0;i<3;i++) expect((await handlePublicPowerFinderTileRequest(request,env))?.headers.get("x-gridpulse-cache")).toBe("MISS");
    expect(query).toHaveBeenCalledTimes(4);
  });
});
