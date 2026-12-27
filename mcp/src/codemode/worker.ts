// Code Mode worker thread (canonical copy; see README.md). Runs one guest at a
// time, each in a new QuickJS instance on a fresh WebAssembly.Memory capped at
// limits.memoryMb (QuickJS's own memory limit is not enforced in the WASM
// build). Only the compiled WebAssembly.Module is reused. Host calls go to the
// main thread as strings; a reply for a call not pending in this run is dropped.
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { parentPort } from "node:worker_threads";
import variantImport from "@jitl/quickjs-wasmfile-release-sync";
import { newQuickJSWASMModuleFromVariant, newVariant, shouldInterruptAfterDeadline } from "quickjs-emscripten-core";
import type { QuickJSDeferredPromise, QuickJSHandle, QuickJSSyncVariant } from "quickjs-emscripten-core";
import { finalizeGuestOutput, guestFailure } from "./guest.js";
import type { CodeModeLimits, CodeModeOutcome, FromWorker, ToWorker } from "./guest.js";

type Pending = (ok: boolean, text: string) => void;
type Run = { id: number; pending: Map<number, Pending> };

const port = parentPort;
if (!port) throw new Error("codemode worker must run in a worker thread");
// The typings describe the CommonJS build (an object with a default key); Node's ESM import returns the variant.
const variant = ("default" in variantImport ? variantImport.default : variantImport) as QuickJSSyncVariant;
// lib ES2022 has no WebAssembly types; the global exists in every supported Node.
const { WebAssembly: Wasm } = globalThis as unknown as {
  WebAssembly: { compile(b: Uint8Array): Promise<object>; Memory: new (d: { initial: number; maximum: number }) => object };
};
const wasmModule = await Wasm.compile(readFileSync(createRequire(import.meta.url).resolve("@jitl/quickjs-wasmfile-release-sync/wasm")));
const MIN_PAGES = 256; // 64 KB pages: 16 MB, the build's minimum; 16 pages per MB below

let active: Run | null = null;
const send = (msg: FromWorker) => port.postMessage(msg);

port.on("message", (msg: ToWorker) => {
  if (msg?.t === "ret") {
    const settle = active?.id === msg.id ? active.pending.get(msg.callId) : undefined;
    if (!settle) return; // late or foreign reply
    active!.pending.delete(msg.callId);
    settle(msg.ok === true, String(msg.text));
    return;
  }
  if (msg?.t !== "run") return;
  if (active) return send({ t: "done", id: msg.id, outcome: { ok: false, code: "busy", error: "worker is busy", logs: [] }, trapped: false });
  const job: Run = { id: msg.id, pending: new Map() };
  active = job;
  execute(job, msg.script, msg.limits)
    .catch((e: unknown) => ({ outcome: trapOutcome(e), trapped: true }))
    .then(({ outcome, trapped }) => {
      job.pending.clear();
      active = null;
      send({ t: "done", id: job.id, outcome, trapped });
    });
});
send({ t: "ready" });

async function execute(job: Run, script: string, limits: CodeModeLimits): Promise<{ outcome: CodeModeOutcome; trapped: boolean }> {
  const wasmMemory = new Wasm.Memory({ initial: MIN_PAGES, maximum: Math.max(MIN_PAGES, limits.memoryMb * 16) });
  const QuickJS = await newQuickJSWASMModuleFromVariant(newVariant(variant, { wasmModule, wasmMemory }));
  const rt = QuickJS.newRuntime();
  rt.setMaxStackSize(256 * 1024);
  const deadline = Date.now() + limits.timeoutMs;
  rt.setInterruptHandler(shouldInterruptAfterDeadline(deadline));
  const ctx = rt.newContext();
  const deferreds = new Set<QuickJSDeferredPromise>();
  let closed = false;
  // A trap (host RangeError from stack exhaustion, WebAssembly.RuntimeError) leaves
  // the instance unusable: stop touching it and let the pool recycle this worker.
  let trapped: unknown = null;
  let wake!: (v: { trap: unknown } | { timeout: true }) => void;
  const interrupted = new Promise<{ trap: unknown } | { timeout: true }>((resolve) => (wake = resolve));
  const guard = (fn: () => void) => {
    if (closed || trapped) return;
    try {
      fn();
    } catch (e) {
      trapped = e;
      wake({ trap: e });
    }
  };
  const pump = () => guard(() => rt.executePendingJobs().error?.dispose());
  let callSeq = 0;
  let timer: NodeJS.Timeout | undefined;

  try {
    const bridge = ctx.newFunction("__mc_call", (nameH: QuickJSHandle, argsH: QuickJSHandle) => {
      const name = ctx.typeof(nameH) === "string" ? ctx.getString(nameH).slice(0, 64) : "";
      const argsJson = ctx.typeof(argsH) === "string" ? ctx.getString(argsH) : "";
      const deferred = ctx.newPromise();
      deferreds.add(deferred);
      const settle: Pending = (ok, text) => {
        if (Date.now() >= deadline) return wake({ timeout: true }); // never resume a guest past its deadline
        guard(() => {
          const h = ok ? ctx.newString(text) : ctx.newError({ name: "CrystalError", message: text });
          if (ok) deferred.resolve(h);
          else deferred.reject(h);
          h.dispose();
          deferreds.delete(deferred);
          deferred.dispose();
        });
        pump();
      };
      if (Date.now() >= deadline) {
        queueMicrotask(() => wake({ timeout: true }));
      } else if (argsJson.length > limits.maxArgChars) {
        // Settle outside this host function; never re-enter QuickJS from inside it.
        queueMicrotask(() => settle(false, `crystal.${name} arguments exceed ${limits.maxArgChars} characters`));
      } else {
        const callId = ++callSeq;
        job.pending.set(callId, settle);
        send({ t: "call", id: job.id, callId, name, argsJson });
      }
      return deferred.handle;
    });
    ctx.setProp(ctx.global, "__mc_call", bridge);
    bridge.dispose();

    const failed = (h: QuickJSHandle) => {
      const outcome = guestFailure(describe(ctx.dump(h)), limits);
      h.dispose();
      return { outcome, trapped: false };
    };
    const evaluated = ctx.evalCode(script, "execute.js");
    if (evaluated.error) return failed(evaluated.error);
    const native = ctx.resolvePromise(evaluated.value);
    evaluated.value.dispose();
    pump();
    timer = setTimeout(() => wake({ timeout: true }), Math.max(0, deadline - Date.now()));
    const settled = await Promise.race([native.then((r) => ({ r })), interrupted]);
    if ("trap" in settled) return { outcome: trapOutcome(settled.trap), trapped: true };
    // A result is accepted only if the guest finished before its deadline.
    if ("timeout" in settled || Date.now() >= deadline) return { outcome: guestFailure("InternalError: interrupted", limits), trapped: false };
    if (settled.r.error) return failed(settled.r.error);
    const raw = ctx.typeof(settled.r.value) === "string" ? ctx.getString(settled.r.value) : undefined;
    settled.r.value.dispose();
    return { outcome: finalizeGuestOutput(raw, limits), trapped: false };
  } catch (e) {
    trapped ??= e;
    return { outcome: trapOutcome(trapped), trapped: true };
  } finally {
    clearTimeout(timer);
    closed = true;
    try {
      if (!trapped) [...deferreds, ctx, rt].forEach((h) => h.dispose());
    } catch {
      // Teardown can fail on a leaked handle; the instance is discarded after this run either way.
    }
  }
}

function trapOutcome(e: unknown): CodeModeOutcome {
  const text = String((e as Error)?.message ?? e).split("\n")[0].slice(0, 200);
  if (e instanceof RangeError) return { ok: false, code: "worker_failed", error: "StackOverflowError: guest exhausted the native stack", logs: [] };
  if (/memory/i.test(text)) return { ok: false, code: "memory", error: `MemoryLimitError: ${text}`, logs: [] };
  return { ok: false, code: "worker_failed", error: `SandboxTrap: ${text}`, logs: [] };
}

function describe(err: unknown): string {
  if (!err || typeof err !== "object") return String(err).slice(0, 1000);
  const { name, message } = err as { name?: unknown; message?: unknown };
  return `${typeof name === "string" ? name : "Error"}: ${typeof message === "string" ? message : "unknown error"}`.slice(0, 1000);
}
