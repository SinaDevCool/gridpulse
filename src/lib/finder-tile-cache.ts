import { finderCachePartition, finderReleaseMatches, neonFinderConfigured, type NeonFinderEnv } from "./neon-finder-public";

const MIME_TYPE = "application/vnd.mapbox-vector-tile";
const TILE_CACHE_RELEASE = "finder-evidence-v4";
const CONSERVATIVE_EDGE_SECONDS = 300;
const QUALIFIED_EDGE_SECONDS = 86_400;
type TileParameters = {
  z: number;
  x: number;
  y: number;
  registryOnly: boolean;
  includeGeneration: boolean;
  includeStorage: boolean;
};

export function tileCachePolicy(requestUrl: URL, env: NeonFinderEnv, tile: TileParameters) {
  // Long TTL is available only to a client pinned to the admitted immutable
  // Neon release. Old/missing-token probes cannot share that cache namespace.
  const versioned = neonFinderConfigured(env) &&
    requestUrl.searchParams.has("release") && finderReleaseMatches(requestUrl, env);
  const key = new URL(`/api/power-finder/tile/${tile.z}/${tile.x}/${tile.y}`, requestUrl.origin);
  key.searchParams.set("release", TILE_CACHE_RELEASE);
  key.searchParams.set("provider", finderCachePartition(env));
  key.searchParams.set("pinned", String(versioned));
  key.searchParams.set("encoding", "mvt-identity");
  key.searchParams.set("content", tile.registryOnly ? "registry" : "grid");
  key.searchParams.set("generation", String(tile.includeGeneration));
  key.searchParams.set("storage", String(tile.includeStorage));
  return {
    key: new Request(key, { method: "GET" }),
    edgeSeconds: versioned ? QUALIFIED_EDGE_SECONDS : CONSERVATIVE_EDGE_SECONDS,
    // Outward cache is deliberately separate: the request must reach the
    // Worker's release gate after a Neon cutover, even for an old browser URL.
    clientControl: env.PUBLIC_FINDER_PROVIDER === "neon"
      ? "public, max-age=0, must-revalidate"
      : "public, max-age=60, must-revalidate",
  };
}

export function decodeTileBytes(encoded: unknown): Uint8Array<ArrayBuffer> {
  if (typeof encoded !== "string" || !encoded.startsWith("\\x") || encoded.length % 2 !== 0 || /[^0-9a-f]/i.test(encoded.slice(2)))
    throw new Error("Tile origin returned invalid bytea data.");
  // A tile with no features is a valid zero-length MVT.
  const bytes = new Uint8Array((encoded.length - 2) / 2);
  for (let index = 2; index < encoded.length; index += 2)
    bytes[(index - 2) / 2] = Number.parseInt(encoded.slice(index, index + 2), 16);
  return bytes;
}

export function tileCache() {
  return typeof caches === "undefined"
    ? null
    : (caches as CacheStorage & { default?: Cache }).default ?? null;
}

type TileCachePolicy = ReturnType<typeof tileCachePolicy>;

export function publishedTile(response: Response, policy: TileCachePolicy, state: "HIT" | "MISS") {
  const headers = new Headers(response.headers);
  headers.set("cache-control", policy.clientControl);
  headers.set("x-gridpulse-cache", state);
  headers.set("x-gridpulse-tile-cache-ttl", String(policy.edgeSeconds));
  // Cached timing is the original fill, not a duration for this request.
  if (state === "HIT") headers.delete("server-timing");
  // Internal cache age must not be interpreted as browser freshness.
  headers.delete("age");
  return new Response(response.body, { status: 200, headers });
}

export async function matchCachedTile(cache: Cache | null, policy: TileCachePolicy) {
  const hit = await cache?.match(policy.key).catch(() => undefined);
  // Only serve the expected binary representation. Never publish an error,
  // HTML fallback, redirect, or alternate compression variant as a tile.
  if (hit?.status !== 200 || hit.headers.get("content-type") !== MIME_TYPE ||
      hit.headers.has("content-encoding")) return undefined;
  return publishedTile(hit, policy, "HIT");
}

export function cacheableTile(bytes: Uint8Array<ArrayBuffer>, policy: TileCachePolicy, elapsed: number) {
  return new Response(bytes, { headers: {
    "content-type": MIME_TYPE,
    // Cache API stores this synthetic key directly. Use max-age rather than
    // relying on stale-if-error or browser/zone TTLs.
    "cache-control": `public, max-age=${policy.edgeSeconds}`,
    "x-content-type-options": "nosniff",
    "server-timing": `tile-origin;dur=${elapsed}`,
  } });
}
