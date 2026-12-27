// Bounded readiness checks: the backend's HTTP endpoint, then its indexes.
import { request } from "node:http";
import { setTimeout as sleep } from "node:timers/promises";
import { ConvexBackendLifecycleError } from "./errors.mjs";

const fail = (code, message, cause) => new ConvexBackendLifecycleError(code, message, { cause });

/** GET `http://127.0.0.1:<port><path>`, no proxy: `{ status, body }`, or null if unreachable, cancelled or not complete within `timeoutMs`. */
export const loopbackGet = (port, path, timeoutMs, signal) =>
  new Promise((resolve) => {
    const bound = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
    const req = request({ host: "127.0.0.1", port, path, agent: false, signal: bound }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.length < 64 && chunks.push(chunk)); // first chunks only
      res.on("end", () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
      res.on("close", () => resolve(null)); // destroyed before the end
    });
    req.on("error", () => resolve(null));
    req.end();
  });

/** The backend's two refusals while it rebuilds indexes, as the upstream backend words them. */
export function isIndexBootstrappingError(error) {
  return /\b(?:Search indexes|Vector indexes are) bootstrapping and not yet available for use\b/.test(String(error?.message ?? error ?? ""));
}

/**
 * Index readiness: `probe({ signal, attempt })` runs one real query on the needed indexes; resolving is ready, a bootstrapping
 * rejection retries after `intervalMs`, anything else is `INDEX_PROBE_FAILED`. Bounds: `attemptTimeoutMs` per attempt (its signal
 * aborts), `timeoutMs` (`INDEX_READY_TIMEOUT`), `signal` (`ABORTED`), `until` (rejection ends it). Resolves `{ attempts, waitedMs }`.
 */
export async function waitForIndexReady(probe, options = {}) {
  const { timeoutMs = 60_000, intervalMs = 250, attemptTimeoutMs = 10_000, signal, until, isRetryable = isIndexBootstrappingError } = options;
  if (typeof probe !== "function") throw fail("INVALID_OPTIONS", "waitForIndexReady needs a probe function");
  for (const [name, value] of Object.entries({ timeoutMs, intervalMs, attemptTimeoutMs })) {
    if (!Number.isFinite(value) || value <= 0) throw fail("INVALID_OPTIONS", `${name} must be a positive number`);
  }
  const started = Date.now();
  const deadline = started + timeoutMs;
  const stop = new AbortController();
  const onAbort = () => stop.abort(fail("ABORTED", "Waiting for index readiness was cancelled", signal?.reason));
  if (signal?.aborted) onAbort();
  signal?.addEventListener("abort", onAbort, { once: true });
  until?.catch((error) => stop.abort(error));
  const stopped = new Promise((_, reject) => {
    if (stop.signal.aborted) return reject(stop.signal.reason);
    stop.signal.addEventListener("abort", () => reject(stop.signal.reason), { once: true });
  });
  stopped.catch(() => {});
  let lastReason = "no attempt finished";
  try {
    for (let attempt = 1; ; attempt += 1) {
      if (stop.signal.aborted) throw stop.signal.reason; // never probe once cancelled
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      const attemptController = new AbortController();
      let timer;
      const timedOut = new Promise((resolve) => (timer = setTimeout(resolve, Math.min(attemptTimeoutMs, remaining), { timedOut: true })));
      const outcome = await Promise.race([
        stopped,
        timedOut,
        Promise.resolve()
          .then(() => probe({ signal: attemptController.signal, attempt }))
          .then(() => ({ ready: true }), (error) => ({ error })),
      ])
        .catch((reason) => Promise.reject(attemptController.abort(reason) ?? reason)) // cancelled or ended: abort the probe too
        .finally(() => clearTimeout(timer));
      if (outcome.ready) return { attempts: attempt, waitedMs: Date.now() - started };
      const { error } = outcome;
      if (outcome.timedOut) {
        attemptController.abort(new Error("attempt timed out"));
        lastReason = `attempt ${attempt} ran over ${attemptTimeoutMs} ms`;
      } else if (isRetryable(error)) lastReason = String(error?.message ?? error);
      else throw fail("INDEX_PROBE_FAILED", `Index readiness probe failed: ${error?.message ?? error}`, error);
      const pause = Math.min(intervalMs, deadline - Date.now());
      if (pause > 0) await Promise.race([stopped, sleep(pause)]);
    }
    throw fail("INDEX_READY_TIMEOUT", `Indexes not ready after ${timeoutMs} ms (last: ${lastReason})`);
  } finally {
    signal?.removeEventListener("abort", onAbort);
    if (!stop.signal.aborted) stop.abort(null);
  }
}
