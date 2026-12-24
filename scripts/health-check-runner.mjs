import { setTimeout as sleep } from "node:timers/promises";

// Only the existing public vector-tile probes get bounded retries. Do not retry
// application/auth/schema failures or the scenario POST.
const TRANSIENT_TILE_HTTP = new Set([502, 503, 504]);
const TRANSIENT_CONNECTION = new Set([
  "ECONNRESET", "EPIPE", "ETIMEDOUT", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT",
]);
const RETRY_DELAY_MS = [1_000, 2_000];

function canRetryTile(check) {
  const tileName = ["public-grid-vector-tile", "public-registry-vector-tile"].includes(check.name);
  if (!tileName || check.retryTransientTileGet !== true) return false;
  let url;
  try { url = new URL(check.url); } catch { return false; }
  const query = url.searchParams.get("content");
  return check.retryTransientTileGet === true && tileName &&
    ["http:", "https:"].includes(url.protocol) && !url.username && !url.password &&
    url.pathname === "/api/power-finder/tile/8/137/84" &&
    query === (check.name === "public-grid-vector-tile" ? "grid" : "registry") &&
    (check.options?.method ?? "GET").toUpperCase() === "GET" &&
    check.options?.body == null && !check.options?.headers && !check.headers &&
    check.expectedStatus === 200;
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

/** Retry only fetch-stage network failures with an explicit transient code.
 * TLS, NXDOMAIN, arbitrary TypeError, caller cancellation and semantic errors are terminal.
 */
function transientConnection(error) {
  return error instanceof TypeError && TRANSIENT_CONNECTION.has(error.cause?.code);
}

/** One deadline covers all attempts, body reads and backoff (30s on tile
 * probes, unchanged). No retry creates another check-level timeout.
 */
export async function runHealthCheck(check, {
  fetchImpl = globalThis.fetch,
  delay = (ms, signal) => sleep(ms, undefined, { signal }),
  callerSignal,
} = {}) {
  const startedAt = performance.now();
  const deadline = AbortSignal.timeout(check.timeoutMs ?? 20_000);
  const signal = callerSignal ? AbortSignal.any([callerSignal, deadline]) : deadline;
  const retryTile = canRetryTile(check);
  const attempts = [];
  let retryInterrupted;
  for (let index = 0; index < (retryTile ? 3 : 1); index += 1) {
    const attemptStarted = performance.now();
    const attempt = { attempt: index + 1, elapsed_ms: 0 };
    let phase = "fetch";
    try {
      signal.throwIfAborted();
      const response = await fetchImpl(check.url, {
        ...check.options,
        headers: check.options?.headers ?? check.headers,
        redirect: "follow",
        signal,
      });
      signal.throwIfAborted();
      phase = "http";
      attempt.http_status = response.status;
      if (response.status !== check.expectedStatus) {
        // Release the error response rather than downloading a proxy error body.
        void response.body?.cancel().catch(() => {});
        throw new Error(`expected HTTP ${check.expectedStatus}, received ${response.status}`);
      }
      phase = "validation";
      if (check.validate) await check.validate(response);
      signal.throwIfAborted();
      attempt.status = "pass";
      attempt.phase = "validation";
      attempt.elapsed_ms = Math.round(performance.now() - attemptStarted);
      attempts.push(attempt);
      return {
        name: check.name, status: "pass", outcome: index ? "recovered" : "first_attempt_pass",
        http_status: response.status, elapsed_ms: Math.round(performance.now() - startedAt),
        ...(index ? {
          original_error: attempts[0].error,
          attempts,
          ...(attempts[0].http_status === undefined ? {} : { original_http_status: attempts[0].http_status }),
        } : {}),
      };
    } catch (error) {
      attempt.status = "fail";
      attempt.phase = phase;
      attempt.error = errorMessage(error);
      if (phase === "fetch" && typeof error?.cause?.code === "string")
        attempt.network_error_code = error.cause.code;
      attempt.elapsed_ms = Math.round(performance.now() - attemptStarted);
      const retryable = retryTile && !signal.aborted &&
        (phase === "http" && TRANSIENT_TILE_HTTP.has(attempt.http_status) ||
          phase === "fetch" && transientConnection(error));
      attempt.retryable = retryable;
      attempts.push(attempt);
      if (!retryable || index >= RETRY_DELAY_MS.length) break;
      attempt.retry_delay_ms = RETRY_DELAY_MS[index];
      try {
        signal.throwIfAborted();
        await delay(attempt.retry_delay_ms, signal);
        signal.throwIfAborted();
      } catch (interruption) {
        retryInterrupted = errorMessage(interruption);
        break;
      }
    }
  }
  const last = attempts.at(-1), first = attempts[0];
  return {
    name: check.name, status: "fail", outcome: "failed",
    elapsed_ms: Math.round(performance.now() - startedAt),
    error: retryInterrupted ? `${last.error}; retry interrupted: ${retryInterrupted}` : last.error,
    ...(last.http_status === undefined ? {} : { http_status: last.http_status }),
    ...(first.http_status === undefined ? {} : { original_http_status: first.http_status }),
    original_error: first.error,
    ...(retryInterrupted ? { retry_interrupted: retryInterrupted } : {}),
    attempts,
  };
}

export async function runHealthChecks(checks, options) {
  const results = [];
  for (const check of checks) {
    results.push(await runHealthCheck(check, options));
  }
  return {
    status: results.some(result => result.status === "fail") ? "fail" : "pass",
    recovered_checks: results.filter(result => result.outcome === "recovered").length,
    degraded: results.some(result => result.outcome === "recovered"),
    checks: results,
  };
}
