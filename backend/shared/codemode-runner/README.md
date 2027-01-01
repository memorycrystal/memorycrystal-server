# Code Mode runner

Runs agent-written JavaScript for Code Mode `execute` in QuickJS compiled to WebAssembly, inside a small `worker_threads` pool (guest and worker: ILL-1624; pool: ILL-1641; epic ILL-1576). The design follows the ILL-1578 spike in `experiments/codemode-sandbox/RESULTS.md`. Nothing here imports from `experiments/`.

Hybrid tool mode (`hybrid.ts`, ILL-1625) exposes it as the opt-in `execute` tool. Classic tool mode stays the default.

## Files and copies

This directory holds the canonical source. `node scripts/generate-mcp-tool-contract.mjs` copies `guest.ts`, `hybrid.ts`, `runner.ts` and `worker.ts` into `mcp-server/src/codemode/` and `packages/mcp-server/src/codemode/`. Each package compiles its own copy, so a Railway build rooted at `packages/mcp-server` needs nothing outside that package. `--check` fails when a copy drifts, and CI runs it.

| File | Runs on | Does |
|---|---|---|
| `guest.ts` | both threads | Limits, result types, worker protocol, guest prelude, output checks, host-error redaction |
| `worker.ts` | worker thread | One guest at a time in a new QuickJS instance on a fresh, capped `WebAssembly.Memory` |
| `runner.ts` | main thread | Pool, queue, host calls, deadlines, cancellation, cleanup |
| `hybrid.ts` | main thread | `CRYSTAL_TOOL_MODE`, the `search` and `execute` tools, host-call checks and binding |

Runtime dependencies are pinned in both packages: `quickjs-emscripten-core` and `@jitl/quickjs-wasmfile-release-sync`, both 0.32.0, MIT, WebAssembly only, no install scripts.

## Host interface

Each `execute()` names its host for that call only. The runner keeps no method catalogue.

```ts
const runner = createCodeModeRunner({ poolSize: 2 });
const result = await runner.execute(code, {
  host: { methods: ["recall"], call: (method, args, { signal }) => client.recall(args, { signal }) },
  limits: { timeoutMs: 5000 },
  signal, // optional caller cancellation
});
```

The guest sees `crystal.<method>(args)`. The guest decides the input form by parsing, not by how the code starts: code that parses as an expression is evaluated (a resulting function is then called), and anything else runs as an async function body. Only one form is ever run, so user code and its host calls run once. Only strings cross between the guest and the host. The main thread JSON-encodes every host result before posting it, so a result that cannot be encoded (a `BigInt`, a cycle, a throwing `toJSON`, or a function, symbol or `toJSON()` that gives no JSON) reaches the guest as a short error. `undefined` is the one non-JSON result allowed; it becomes `null`. A host error whose message cannot be read reaches the guest as `crystal.<method> failed`. It never fails a `postMessage`, so it cannot crash the host process. The Phase 0 prototype posted the raw value, and a non-cloneable result ended the host process with `DataCloneError`.

## Limits

Every limit has a default, a minimum and a maximum (`guest.ts`). Each execution gets a new QuickJS instance whose heap is a new `WebAssembly.Memory` with `maximum` set from `memoryMb`. QuickJS's own memory limit is not enforced in the WASM build, so this cap is the real one. Time is bounded three ways: the QuickJS interrupt handler, a worker-side timer for guests waiting on host calls, and a main-thread hard deadline (`timeoutMs` plus `hardKillGraceMs`) that terminates the worker. After the deadline, no host reply resumes the guest, no new host call is sent and no result is accepted. Host calls per execution, argument size, reply size, result size, log lines, log line length, code size and the wait queue are all capped. Going over a cap gives an error, and the runner stays usable. Concurrent host calls have a cap too, but a call over it waits until another one ends, so `Promise.all` over a long list works.

## Lifetime and settlement

- `execute()` settles exactly once and never rejects. Every failure has a `code`: `invalid_input`, `guest_error`, `timeout`, `memory`, `output_limit`, `cancelled`, `worker_failed`, `busy` or `closed`.
- Every host call gets its own `AbortSignal`. The signal is aborted when the call passes `hostCallTimeoutMs`, when the execution ends for any reason (result, timeout, caller cancellation, worker failure), or when the runner closes.
- A host result that arrives after its call ended is dropped. It never reaches this guest or a later one.
- Deadlines do not rely on timers alone, which fire late when the main thread is busy. Every host result and worker message also checks the clock. A host result past `hostCallTimeoutMs` is a timeout, and its signal is aborted. No host call is dispatched after `timeoutMs`: the runner reads its monotonic clock once more after validating the call and parsing its arguments, right before invoking the host, and that reading decides. After the hard deadline the execution times out and its worker is replaced.
- Nothing is retried, neither a host call nor an execution. A worker that exits, throws, traps, is cancelled mid-run or misses the hard deadline is terminated. Its execution fails, and a fresh worker is started when the next execution needs one. A worker that fails before it is ready, or whose constructor throws, fails one waiting execution, so a broken install cannot loop.
- `close()` resolves only after every worker has exited, including workers terminated earlier by a cancellation. Once closed, a worker is never returned to the pool, even if `close()` is called from a host abort listener.
- The runner never logs. Arguments, results and guest output appear only in the returned result.

## What cancellation cannot do

Aborting a signal is a request, not a rollback.

- It cannot undo work a host call has already completed. A write that committed before the abort stays committed.
- It cannot stop a host operation that ignores the signal. That operation keeps running until it finishes on its own; the runner only discards its result.

Host functions that write must check the signal before they commit, or accept that a cancelled or timed-out execution may still have written. The test suite shows this with a write that ignores its signal. The write completes once after its worker dies, and it is not retried.

## Hybrid tool mode

`CRYSTAL_TOOL_MODE=hybrid` makes either server list `crystal_recall`, `crystal_remember`, `search` and `execute`. Unset or `classic` keeps the classic tools; any other value stops the server at startup. On the hosted server each request may choose instead with `?tool_mode=hybrid` or `?tool_mode=classic` in its URL; any other, empty or repeated value is answered with HTTP 400 and runs nothing, and a request without it gets the server's mode. Its log line names the mode and, for `tools/call`, a known tool name or `(unknown tool)`. `CRYSTAL_EXECUTE_TIMEOUT_MS` (1,000 to 60,000) replaces the time limits of one `execute` call and of each host call in it, 5 s and 3 s by default; a private server sets 20 s. In hybrid mode every other classic name is refused as an unknown tool, even by a caller who knows it.

- **What `execute` can call.** Only catalogue methods with a shared contract and a typed result. On both servers these are `recall`, `trace`, `getMemory`, `preflight`, `whatDoIKnow`, `whyDidWe`, `recent`, `searchMessages`, `wake`, `health`, `stats`, `checkpoint`, `remember`, `listKnowledgeBases`, `listKnowledgeBaseMemories`, `queryKnowledgeBase` and `createKnowledgeBase`. `search` shows the same set. The four that write (`checkpoint`, `remember`, `createKnowledgeBase`, and `wake`, which records a session) only add data. Methods that delete, overwrite or re-scope data and the untyped research methods are not offered.
- **Checks at invocation.** The method must be offered, and its arguments must pass its complete contract schema in strict mode: bounds, enums, element types, and no unknown keys. Its result must pass its declared result schema (`CODE_MODE_RESULT_SCHEMAS`, ILL-1649) before the guest sees it; the error names the type and path, never a value. A method without a result schema is not offered. While the host call runs, each server's HTTP request helper accepts only that tool's declared route and refuses any other: the same method, the same path segments with a plain backend id (`[a-z0-9]{10,40}`) for `:id`, and only the query keys listed in `hybrid.ts`, each at most once and encoded as `URLSearchParams` encodes it. The two methods that take `knowledgeBaseName` may also list knowledge bases to resolve it.
- **Per account on a shared server.** The hosted server passes `account`, a SHA-256 of the caller's key. That account's `execute` calls then run one at a time, up to 4 more wait their turn (a further one gets `busy`, a cancelled one leaves the line), and each account gets 20 s of run time, waiting not counted, in any 60 s: a call is stopped when that time runs out, and later calls get `rate_limited` until it frees up. The limits live in one process, like the pool. Servers that pass no account keep only the pool limits.
- **Admission and credentials.** Hosted `execute` first checks the caller's API key with the authenticated `/api/mcp/health` route (5 s limit, cancelled with the request); a refusal or timeout runs nothing and uses no worker. The local HTTP server authenticates every request before it reaches a tool, and stdio uses its configured key. A host call runs the existing classic handler with the caller's own credentials, in the async context of the `execute` request that made it. Without that binding, a reused worker ran a later caller's host calls with the context of the request that started it (the local HTTP test shows this).
- **Results.** Hosted handlers give their `structuredContent` (route plus trimmer). Local `trace`, `getMemory`, `health`, `checkpoint`, `remember` and the knowledge-base methods give their JSON block. Local `recent`, `searchMessages`, `stats` and `wake` have Code Mode bindings that return hosted's shape; `stats` and `wake` need API-key authentication there. A response without its declared lists is an error in `execute`, not an empty result. The local recall family returns a prose block plus its own JSON in classic mode, so `execute` calls its Code Mode bindings instead (`recallForCodeMode`, `preflightForCodeMode`, `whatDoIKnowForCodeMode`, `whyDidWeForCodeMode`). Each sends the same backend requests as its classic handler and returns hosted's shape: the shared `RecallResult` with content cut at 600 characters (500 for `whatDoIKnow` and `whyDidWe`, 400 for `preflight`), and for `whyDidWe` with no decision memory, the fallback with up to 5 related memories (`WhyDidWeResult`). Classic output is unchanged.
- **Cancellation.** A host call's abort signal reaches each server's HTTP request helper, so an execution that ends aborts its in-flight backend requests. Convex SDK calls on the local JWT path take no signal; only their results are dropped. Over stdio, MCP cancellation (`notifications/cancelled`) cancels `execute`. Streamable HTTP is stateless on both servers, so a separate cancellation POST reaches a fresh server instance and does nothing; a client cancels by disconnecting, which closes the transport and aborts `execute`.
- **No guest data in logs.** Guest code, arguments and results are never logged. Local `trace` and `getMemory` skip their backend-error diagnostics during host calls, because backend errors can echo arguments. `execute` returns `{ result, logs? }`, a truncated preview, or an error with its `code`, never the stats. Local error strings are redacted one by one before the JSON is built.

## Tests

`mcp-server/tests/codemode-worker.test.mjs` drives the worker over its message protocol. `mcp-server/tests/codemode-runner.test.mjs` runs the pool against an in-memory mock host. `mcp-server/tests/code-mode-hybrid.test.mjs` drives both built servers over stdio and streamable HTTP with real MCP clients and a mock backend. `mcp-server/tests/code-mode-typed-discovery.test.mjs` pins the offered set and type-checks real results from both servers against the declarations `search` returns, so a result that leaves its declaration fails CI. All use synthetic data and need `npm run build` in `mcp-server`; the hybrid test also needs it in `packages/mcp-server`. Fixture workers in `mcp-server/tests/fixtures/codemode/` simulate worker exits, crashes and startup failures.
