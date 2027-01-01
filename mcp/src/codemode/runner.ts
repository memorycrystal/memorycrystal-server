// Code Mode runner: a worker_threads pool running guest code in QuickJS-WASM (canonical copy,
// ILL-1641; hybrid.ts runs execute on it). Settlement, cancellation and retry rules: README.md. Aborting
// a host call cannot undo completed work or stop an operation that ignores the signal.
import { Worker } from "node:worker_threads";
import { buildGuestScript, checkMethodNames, resolveLimits, sanitizeHostError } from "./guest.js";
import type { CodeModeErrorCode, CodeModeLimits, CodeModeOutcome, CodeModeResult, CodeModeStats, FromWorker, ToWorker } from "./guest.js";

export * from "./guest.js";

/** The host for one execution: the methods the guest may call as crystal.<name>(args), and how to run them. */
export interface CodeModeHost {
  readonly methods: readonly string[];
  /** Result must be JSON-serializable. Honour `signal` before committing writes. */
  call(method: string, args: Record<string, unknown>, ctx: { signal: AbortSignal }): unknown;
}
/** `signal`: caller cancellation; it ends the execution and terminates its worker. `timeLimit`: called when a worker starts the execution with its timeoutMs; a smaller whole number of at least 10 ms replaces it. */
export type ExecuteOptions = { host: CodeModeHost; limits?: Partial<CodeModeLimits>; signal?: AbortSignal; timeLimit?: (timeoutMs: number) => number };
// maxQueue: executions waiting for a worker (more fail with "busy"); hardKillGraceMs: after
// timeoutMs, before the worker is terminated; workerUrl and now (a monotonic millisecond clock): tests only.
export type CodeModeRunnerOptions = Partial<Record<"poolSize" | "maxQueue" | "startupTimeoutMs" | "hardKillGraceMs", number>> & {
  workerUrl?: URL;
  now?: () => number;
};
export type CodeModeRunnerState = Record<"workers" | "idle" | "busy" | "starting" | "queued" | "pendingHostCalls", number>;
export interface CodeModeRunner {
  execute(code: string, options: ExecuteOptions): Promise<CodeModeResult>;
  state(): CodeModeRunnerState;
  /** Fail queued and running executions with "closed" and terminate every worker. */
  close(): Promise<void>;
}

type Fail = (code: CodeModeErrorCode, error: string) => void;
type Job = { onMessage(msg: FromWorker): void; fail: Fail };
type Slot = { worker: Worker; state: "starting" | "idle" | "busy" | "dead"; job: Job | null; exited: Promise<void> };
type Waiter = { start(slot: Slot): void; fail: Fail };
type Call = { ac: AbortController; timer: NodeJS.Timeout };

function intOption(value: unknown, fallback: number, min: number, max: number, name: string): number {
  if (value === undefined) return fallback;
  if (Number.isInteger(value) && (value as number) >= min && (value as number) <= max) return value as number;
  throw new RangeError(`${name} must be an integer from ${min} to ${max}`);
}

export function createCodeModeRunner(options: CodeModeRunnerOptions = {}): CodeModeRunner {
  const poolSize = intOption(options.poolSize, 2, 1, 32, "poolSize");
  const maxQueue = intOption(options.maxQueue, 32, 0, 1024, "maxQueue");
  const startupTimeoutMs = intOption(options.startupTimeoutMs, 10_000, 100, 120_000, "startupTimeoutMs");
  const graceMs = intOption(options.hardKillGraceMs, 1_000, 10, 60_000, "hardKillGraceMs");
  const workerUrl = options.workerUrl ?? new URL("./worker.js", import.meta.url);
  const now = options.now ?? (() => performance.now());
  const slots = new Set<Slot>();
  const exiting = new Set<Promise<void>>(); // dropped workers until they emit 'exit'; close() awaits them
  const idle: Slot[] = [];
  const waiters: Waiter[] = [];
  let closed = false;
  let seq = 0;
  let pendingHostCalls = 0;
  const count = (s: Slot["state"]) => [...slots].filter((slot) => slot.state === s).length;
  const queued = () => Math.max(0, waiters.length - count("starting"));

  /** Start a worker; returns false if the constructor threw, after failing one waiter. */
  function spawn(): boolean {
    let worker: Worker;
    try {
      worker = new Worker(workerUrl, { resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 } });
    } catch {
      waiters.shift()?.fail("worker_failed", "Code Mode worker failed to start: could not create a worker");
      return false;
    }
    const slot: Slot = { worker, state: "starting", job: null, exited: new Promise((r) => worker.once("exit", () => r())) };
    slots.add(slot);
    const startTimer = setTimeout(() => drop(slot, "worker did not start in time"), startupTimeoutMs);
    worker.on("message", (msg: FromWorker) => {
      if (slot.state !== "starting") return slot.job?.onMessage(msg);
      if (msg?.t !== "ready") return;
      clearTimeout(startTimer);
      release(slot);
    });
    worker.on("error", () => {}); // without a listener a worker crash throws in the host; 'exit' follows
    worker.on("messageerror", () => drop(slot, "worker sent an unreadable message"));
    worker.once("exit", () => (clearTimeout(startTimer), drop(slot, "worker exited")));
    return true;
  }

  /** Remove a slot for good. Fails its execution, or one waiter if it never started (no respawn loop). */
  function drop(slot: Slot, reason: string): void {
    if (!slots.delete(slot)) return;
    if (idle.includes(slot)) idle.splice(idle.indexOf(slot), 1);
    const { job, state } = slot;
    slot.state = "dead";
    slot.job = null;
    exiting.add(slot.exited);
    slot.exited.then(() => exiting.delete(slot.exited));
    slot.worker.terminate().catch(() => {});
    if (job) job.fail("worker_failed", `Code Mode worker failed: ${reason}`);
    else if (state === "starting") waiters.shift()?.fail("worker_failed", `Code Mode worker failed to start: ${reason}`);
    pump();
  }

  function release(slot: Slot): void {
    if (slot.state === "dead") return;
    if (closed) return drop(slot, "closed");
    slot.state = "idle";
    slot.job = null;
    slot.worker.unref();
    idle.push(slot);
    pump();
  }

  function pump(): void {
    while (waiters.length && idle.length) {
      const slot = idle.pop()!;
      slot.state = "busy";
      slot.worker.ref();
      waiters.shift()!.start(slot);
    }
    // A failed spawn removes a waiter, so this ends; it never retries a worker for the same waiter.
    for (let starting = count("starting"); !closed && waiters.length > starting && slots.size < poolSize; ) if (spawn()) starting++;
  }

  function execute(code: string, opts: ExecuteOptions): Promise<CodeModeResult> {
    const t0 = performance.now();
    const stats: CodeModeStats = { ms: 0, queuedMs: -1, hostCalls: 0, hostCallsAbortedAtEnd: 0, workerRecycled: false };
    const result = (outcome: CodeModeOutcome): CodeModeResult => {
      const ms = performance.now() - t0;
      return { ...outcome, stats: { ...stats, ms, queuedMs: stats.queuedMs < 0 ? ms : stats.queuedMs } };
    };
    const early = (c: CodeModeErrorCode, error: string) => Promise.resolve(result({ ok: false, code: c, error, logs: [] }));
    let limits: CodeModeLimits;
    let allowed: Set<string>;
    const host = opts?.host;
    try {
      limits = resolveLimits(opts?.limits);
      if (typeof host?.call !== "function") throw new TypeError("host.call must be a function");
      allowed = new Set(checkMethodNames(host.methods));
      if (typeof code !== "string") throw new TypeError("code must be a string");
      if (code.length > limits.maxCodeChars) throw new RangeError(`code exceeds ${limits.maxCodeChars} characters`);
    } catch (e) {
      return early("invalid_input", String((e as Error)?.message ?? e).slice(0, 200));
    }
    if (closed) return early("closed", "Code Mode runner is closed");
    if (opts.signal?.aborted) return early("cancelled", "CancelledError: execution cancelled by the caller");
    if (!idle.length && slots.size >= poolSize && queued() >= maxQueue) return early("busy", `Code Mode runner is busy (queue limit ${maxQueue})`);
    const script = buildGuestScript(code, [...allowed], limits);
    let timeoutError = "";

    return new Promise<CodeModeResult>((resolve) => {
      const id = ++seq;
      const calls = new Map<number, Call>();
      let slot: Slot | null = null;
      let done = false;
      let hardKill: NodeJS.Timeout | undefined;
      // Timers alone miss deadlines when the main thread is delayed, so every message and host
      // result also checks the clock: no dispatch after the deadline, nothing at all after the hard one.
      let deadline = Infinity;
      const overdue = () => now() >= deadline + graceMs && (fail("timeout", timeoutError, true), true);

      const waitingCalls: Array<() => void> = [];
      const endCall = (callId: number, call: Call) => {
        if (calls.get(callId) !== call) return false;
        calls.delete(callId);
        clearTimeout(call.timer);
        pendingHostCalls -= 1;
        if (!done) waitingCalls.shift()?.();
        return true;
      };
      const finish = (outcome: CodeModeOutcome, recycle: boolean) => {
        if (done) return;
        done = true;
        clearTimeout(hardKill);
        opts.signal?.removeEventListener("abort", onAbort);
        if (waiters.includes(waiter)) waiters.splice(waiters.indexOf(waiter), 1);
        const ended = [...calls].filter(([callId, call]) => endCall(callId, call)).map(([, call]) => call);
        stats.hostCallsAbortedAtEnd += ended.length;
        const s = slot;
        slot = null;
        if (s && recycle) stats.workerRecycled = true;
        if (s?.job === job) {
          s.job = null;
          if (recycle) drop(s, "recycled");
          else release(s);
        }
        // Signal after the worker is handed back, so an abort listener that calls close() finds it.
        for (const call of ended) call.ac.abort(new Error("Code Mode execution ended"));
        resolve(result(outcome));
      };
      const fail = (c: CodeModeErrorCode, error: string, recycle: boolean) => finish({ ok: false, code: c, error, logs: [] }, recycle);
      const post = (msg: ToWorker) => {
        try {
          slot?.worker.postMessage(msg);
        } catch {
          fail("worker_failed", "Code Mode worker failed: could not post a message", true);
        }
      };

      const onCall = ({ callId, name: rawName, argsJson }: Extract<FromWorker, { t: "call" }>) => {
        const reply = (ok: boolean, text: string) => done || post({ t: "ret", id, callId, ok, text });
        const name = typeof rawName === "string" ? rawName.slice(0, 64) : "";
        if (!allowed.has(name)) return reply(false, `crystal.${name} is not available`);
        if (stats.hostCalls >= limits.maxHostCalls) return reply(false, `host call limit (${limits.maxHostCalls}) reached`);
        if (typeof argsJson !== "string" || argsJson.length > limits.maxArgChars) return reply(false, `crystal.${name} arguments exceed ${limits.maxArgChars} characters`);
        let args: unknown;
        try {
          args = JSON.parse(argsJson);
        } catch {
          return reply(false, `crystal.${name} arguments are not JSON`);
        }
        if (!args || typeof args !== "object" || Array.isArray(args)) return reply(false, `crystal.${name} takes one object argument`);
        stats.hostCalls += 1;
        // Calls over the limit wait for a free place. maxHostCalls bounds how many can wait.
        const begin = () => startCall(callId, name, args as Record<string, unknown>, reply);
        if (calls.size >= limits.maxPendingHostCalls) waitingCalls.push(begin);
        else begin();
      };
      const startCall = (callId: number, name: string, args: Record<string, unknown>, reply: (ok: boolean, text: string) => unknown) => {
        // Final boundary, after validation and argument parsing: one monotonic reading decides
        // whether the host is invoked at all, and starts the call's own timeout.
        const started = now();
        if (started >= deadline) return (stats.hostCalls -= 1), reply(false, `crystal.${name} was not called: the execution time limit was reached`);
        pendingHostCalls += 1;
        const ac = new AbortController();
        const timeOut = () => {
          if (!endCall(callId, call)) return;
          ac.abort(new Error(`crystal.${name} timed out`));
          reply(false, `crystal.${name} timed out after ${limits.hostCallTimeoutMs} ms`);
        };
        const call: Call = { ac, timer: setTimeout(timeOut, limits.hostCallTimeoutMs) };
        calls.set(callId, call);
        // A late result is dropped: endCall fails once the call has ended, and an overdue one times out.
        const settle = (make: () => [boolean, string]) => {
          if (overdue()) return;
          if (now() - started >= limits.hostCallTimeoutMs) return timeOut();
          if (endCall(callId, call)) reply(...make());
        };
        new Promise((r) => r(host.call(name, args, { signal: ac.signal }))).then(
          (value) => settle(() => serializeReply(name, value, limits)),
          (err) => settle(() => [false, hostError(name, err)]),
        );
      };

      const job: Job = {
        onMessage(msg) {
          if (done || (msg as { id?: number })?.id !== id || overdue()) return;
          if (msg.t === "call") onCall(msg);
          else if (msg.t === "done") finish(msg.outcome, msg.trapped === true);
        },
        fail: (c, error) => fail(c, error, true),
      };
      const waiter: Waiter = {
        start(s) {
          slot = s;
          s.job = job;
          stats.queuedMs = performance.now() - t0;
          let asked: number;
          try {
            asked = opts.timeLimit?.(limits.timeoutMs) ?? limits.timeoutMs;
          } catch {
            return fail("invalid_input", "timeLimit failed", false);
          }
          const run = Number.isInteger(asked) && asked >= 10 && asked < limits.timeoutMs ? { ...limits, timeoutMs: asked } : limits;
          timeoutError = `TimeoutError: execution exceeded ${run.timeoutMs} ms`;
          deadline = now() + run.timeoutMs;
          hardKill = setTimeout(() => fail("timeout", timeoutError, true), run.timeoutMs + graceMs);
          post({ t: "run", id, script, limits: run });
        },
        fail: (c, error) => fail(c, error, false),
      };
      const onAbort = () => fail("cancelled", "CancelledError: execution cancelled by the caller", slot !== null);
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      waiters.push(waiter);
      pump();
    });
  }

  return {
    execute,
    state: () => ({ workers: slots.size, idle: idle.length, busy: count("busy"), starting: count("starting"), queued: queued(), pendingHostCalls }),
    async close() {
      closed = true;
      for (const w of waiters.splice(0)) w.fail("closed", "Code Mode runner closed");
      for (const s of [...slots]) (s.job ? s.job.fail("closed", "Code Mode runner closed") : drop(s, "closed"));
      await Promise.all([...exiting]); // includes workers dropped before close, e.g. after a cancellation
    },
  };
}

/** JSON-encode a host result on the main thread, so every reply is a bounded string. */
function serializeReply(name: string, value: unknown, limits: CodeModeLimits): [boolean, string] {
  let json: string | undefined;
  try {
    // undefined means "no result"; a function, symbol or toJSON() returning undefined is an error.
    json = value === undefined ? "null" : JSON.stringify(value);
  } catch {
    json = undefined;
  }
  if (json === undefined) return [false, `crystal.${name} returned a value that cannot be serialized`];
  if (json.length > limits.maxReplyChars) return [false, `crystal.${name} result exceeds ${limits.maxReplyChars} characters: ask for less, for example with a smaller limit`];
  return [true, json];
}

/** Format a host error without trusting it: its message getter or toString may throw. */
function hostError(name: string, err: unknown): string {
  try {
    return sanitizeHostError(name, err);
  } catch {
    return `crystal.${name} failed`;
  }
}
