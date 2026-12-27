// Code Mode runner: limits, results, worker protocol and guest script (ILL-1624). Canonical copy:
// edit shared/codemode-runner/, then run `node scripts/generate-mcp-tool-contract.mjs` (README.md there).

// [default, min, max]. memoryMb starts at 16: the QuickJS build imports at least 256 pages.
const LIMITS = {
  timeoutMs: [5_000, 10, 60_000], // whole execution: guest CPU plus awaits
  memoryMb: [64, 16, 512], // fresh WebAssembly.Memory per execution
  maxCodeChars: [50_000, 1, 1_000_000],
  maxHostCalls: [100, 0, 10_000], // accepted per execution
  maxPendingHostCalls: [8, 1, 256], // running at once per execution
  hostCallTimeoutMs: [3_000, 10, 60_000],
  maxArgChars: [64_000, 2, 1_000_000], // one host call's JSON arguments
  maxReplyChars: [256_000, 4, 10_000_000], // one host call's JSON result
  maxResultChars: [24_000, 4, 1_000_000], // guest value; longer ones return a preview
  maxLogLines: [50, 0, 1_000],
  maxLogLineChars: [500, 1, 10_000],
} as const satisfies Record<string, readonly [number, number, number]>;

export type CodeModeLimits = { [K in keyof typeof LIMITS]: number };
export const DEFAULT_LIMITS = Object.freeze(Object.fromEntries(Object.entries(LIMITS).map(([k, [v]]) => [k, v]))) as Readonly<CodeModeLimits>;

export function resolveLimits(overrides: Partial<CodeModeLimits> = {}): CodeModeLimits {
  const limits = { ...DEFAULT_LIMITS };
  for (const [key, value] of Object.entries(overrides ?? {})) {
    if (value === undefined) continue;
    if (!Object.prototype.hasOwnProperty.call(LIMITS, key)) throw new RangeError(`unknown limit ${key.slice(0, 40)}`);
    const [, min, max] = LIMITS[key as keyof CodeModeLimits];
    if (!Number.isInteger(value) || value < min || value > max) throw new RangeError(`limit ${key} must be an integer from ${min} to ${max}`);
    limits[key as keyof CodeModeLimits] = value;
  }
  return limits;
}

export type CodeModeErrorCode =
  | "invalid_input" | "guest_error" | "timeout" | "memory" | "output_limit"
  | "cancelled" | "worker_failed" | "busy" | "closed";

// hostCalls: accepted; hostCallsAbortedAtEnd: still running at the end, each signalled;
// workerRecycled: the worker was terminated instead of returned to the pool.
export type CodeModeStats = { ms: number; hostCalls: number; hostCallsAbortedAtEnd: number; workerRecycled: boolean };

export type CodeModeOutcome =
  | { ok: true; value: unknown; logs: string[] }
  | { ok: true; truncated: true; totalChars: number; preview: string; logs: string[] }
  | { ok: false; code: CodeModeErrorCode; error: string; logs: string[] };
export type CodeModeResult = CodeModeOutcome & { stats: CodeModeStats };

export type ToWorker =
  | { t: "run"; id: number; script: string; limits: CodeModeLimits }
  | { t: "ret"; id: number; callId: number; ok: boolean; text: string };
export type FromWorker =
  | { t: "ready" }
  | { t: "call"; id: number; callId: number; name: string; argsJson: string }
  | { t: "done"; id: number; outcome: CodeModeOutcome; trapped: boolean };

const IDENTIFIER = /^[A-Za-z_$][\w$]{0,63}$/;
const RESERVED = new Set(["then", "constructor", "prototype", "__proto__", "toString", "valueOf", "toJSON"]);

/** Validate the per-invocation method list. */
export function checkMethodNames(methods: unknown): string[] {
  if (!Array.isArray(methods) || methods.length > 256) throw new TypeError("host.methods must be an array of at most 256 names");
  if (methods.some((m) => typeof m !== "string" || !IDENTIFIER.test(m) || RESERVED.has(m))) throw new TypeError("host.methods contains an invalid method name");
  return [...new Set(methods as string[])];
}

/** Strip one surrounding Markdown code fence. The guest decides between expression and body form. */
export function normalizeCode(code: string): string {
  const src = code.trim();
  return (/^```[a-zA-Z]*\n([\s\S]*?)\n?```$/.exec(src)?.[1] ?? src).trim();
}

/**
 * Guest script; evaluates to Promise<string> (the output frame). The prelude
 * captures __mc_call(name, argsJson) -> Promise<string> and deletes the global.
 * Only strings cross the boundary.
 */
export function buildGuestScript(code: string, methods: readonly string[], limits: CodeModeLimits): string {
  return `(() => {
  const call = globalThis.__mc_call;
  delete globalThis.__mc_call;
  const stringify = JSON.stringify, parse = JSON.parse, apply = Reflect.apply, slice = String.prototype.slice, Str = String;
  const AsyncFn = (async () => {}).constructor, SyntaxErr = SyntaxError;
  const logs = [];
  const fmt = (v) => { if (typeof v === "string") return v; try { return stringify(v); } catch { return Str(v); } };
  const push = (...a) => {
    if (logs.length >= ${limits.maxLogLines}) return;
    let line = "";
    for (let i = 0; i < a.length; i++) line += (i ? " " : "") + fmt(a[i]);
    logs[logs.length] = apply(slice, line, [0, ${limits.maxLogLineChars}]);
  };
  globalThis.console = Object.freeze({ log: push, info: push, warn: push, error: push, debug: push });
  const table = Object.create(null);
  for (const m of ${JSON.stringify(methods)}) {
    table[m] = (args) => call(m, stringify(args === undefined ? {} : args) ?? "{}").then((s) => parse(s));
  }
  Object.freeze(table);
  globalThis.crystal = new Proxy(table, {
    get(t, k) {
      if (typeof k !== "string" || k === "then" || k in t) return t[k];
      throw new TypeError("crystal." + apply(slice, k, [0, 64]) + " is not a function");
    },
    set() { return false; },
    defineProperty() { return false; },
  });
  // Input forms: an expression (a function expression is then called) or an async function body.
  // Each form is only compiled until one parses, so user code runs exactly once.
  globalThis.__mc_finish = async (source) => {
    delete globalThis.__mc_finish;
    let out;
    try {
      let asExpression = null;
      try {
        asExpression = new AsyncFn("return (" + source + "\\n)");
      } catch (e) {
        if (!(e instanceof SyntaxErr)) throw e;
      }
      let value;
      if (asExpression) {
        value = await asExpression();
        if (typeof value === "function") value = await value();
      } else value = await new AsyncFn(source)();
      const json = value === undefined ? "null" : stringify(value) ?? "null";
      out = json.length > ${limits.maxResultChars}
        ? { ok: true, truncated: true, totalChars: json.length, preview: apply(slice, json, [0, ${limits.maxResultChars}]) }
        : { ok: true, valueJson: json };
    } catch (e) {
      const name = e && typeof e.name === "string" ? e.name : "Error";
      out = { ok: false, error: apply(slice, name + ": " + (e && e.message !== undefined ? Str(e.message) : Str(e)), [0, 1000]) };
    }
    out.logs = logs;
    return stringify(out);
  };
})();
globalThis.__mc_finish(${JSON.stringify(normalizeCode(code))});`;
}

const fail = (code: CodeModeErrorCode, error: string, logs: string[] = []): CodeModeOutcome => ({ ok: false, code, error, logs });

/** Guest or engine error text to an outcome. */
export function guestFailure(error: string, limits: CodeModeLimits, logs: string[] = []): CodeModeOutcome {
  if (/^InternalError: interrupted/.test(error)) return fail("timeout", `TimeoutError: execution exceeded ${limits.timeoutMs} ms`, logs);
  if (/^InternalError: out of memory/.test(error)) return fail("memory", `MemoryLimitError: exceeded ${limits.memoryMb} MB`, logs);
  return fail("guest_error", error.slice(0, 1000), logs);
}

/** Output frame to outcome. The frame is untrusted (a guest can replace prelude values): re-check everything. */
export function finalizeGuestOutput(raw: unknown, limits: CodeModeLimits): CodeModeOutcome {
  if (typeof raw !== "string") return fail("guest_error", "sandbox returned no result");
  // JSON can escape one character into six (a control character or lone surrogate); each log line adds quotes and a comma.
  const hardCap = (limits.maxResultChars + limits.maxLogLines * limits.maxLogLineChars) * 6 + limits.maxLogLines * 3 + 4096;
  if (raw.length > hardCap) return fail("output_limit", "sandbox output exceeded the hard cap");
  let frame: Record<string, unknown>;
  try {
    frame = JSON.parse(raw);
  } catch {
    return fail("guest_error", "sandbox returned invalid JSON");
  }
  if (!frame || typeof frame !== "object") return fail("guest_error", "sandbox returned malformed output");
  const logs = (Array.isArray(frame.logs) ? frame.logs : []).slice(0, limits.maxLogLines).map((l) => String(l).slice(0, limits.maxLogLineChars));
  if (frame.ok !== true) return guestFailure(typeof frame.error === "string" ? frame.error : "Error: execution failed", limits, logs);
  if (frame.truncated === true) {
    const preview = String(frame.preview ?? "").slice(0, limits.maxResultChars);
    return { ok: true, truncated: true, totalChars: Number(frame.totalChars) || 0, preview, logs };
  }
  if (typeof frame.valueJson !== "string" || frame.valueJson.length > limits.maxResultChars) {
    return fail("output_limit", "sandbox returned a malformed value", logs);
  }
  try {
    return { ok: true, value: JSON.parse(frame.valueJson), logs };
  } catch {
    return fail("guest_error", "sandbox returned invalid JSON", logs);
  }
}

const PATHISH = /(?:file:\/\/)?(?:[A-Za-z]:\\|\/)(?:[^\s'"():]+[\\/])+[^\s'"():]*(?::\d+){0,2}/g;
const SECRETS: Array<[RegExp, string]> = [[/Bearer\s+[A-Za-z0-9+/_=.-]{8,}/gi, "Bearer [REDACTED]"], [/\bsk-(?:proj-)?[A-Za-z0-9_-]{10,}\b/g, "sk-[REDACTED]"]];

/** Host error text shown to the guest: one line, no stack, no paths, no known secret shapes. */
export function sanitizeHostError(method: string, err: unknown): string {
  let msg = String(err instanceof Error ? err.message : typeof err === "string" ? err : "unknown error");
  msg = msg.split("\n")[0].replace(PATHISH, "[path]");
  for (const [re, rep] of SECRETS) msg = msg.replace(re, rep);
  return `crystal.${method} failed: ${msg.length > 300 ? `${msg.slice(0, 300)}…` : msg}`;
}
