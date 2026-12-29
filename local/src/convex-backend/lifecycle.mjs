// Runs the verified Convex local backend on one claimed data directory: loopback, beacon off, no Sentry, private per-run
// state, one owner, and a stop that leaves no process of the run. Linux, macOS and Windows x64. Never deletes stored data. See the README.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, rename, rm } from "node:fs/promises";
import { createServer } from "node:net";
import { isAbsolute, join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DATA_DIR_LAYOUT, assertNoPreviousRun, claimDataDir, createRun, ownSoleFile, recordBackendPid } from "./data-dir.mjs";
import { ConvexBackendLifecycleError } from "./errors.mjs";
import { acquireFileLock } from "./lock.mjs";
import { childEnv, openNoFollow } from "./platform.mjs";
import { stopProcessGroup, treeSpawnOptions, vcRuntimeHint } from "./processes.mjs";
import { loopbackGet, waitForIndexReady } from "./readiness.mjs";

export { DATA_DIR_LAYOUT } from "./data-dir.mjs";
export { ConvexBackendLifecycleError } from "./errors.mjs";
export { isIndexBootstrappingError, waitForIndexReady } from "./readiness.mjs";

const LOG_ROTATE_BYTES = 8 * 1024 * 1024;
// Linux caps socket paths at 107 bytes and macOS at 103; the executor's is `<dataDir>/run-XXXXXX/tmp/.tmpXXXXXX/.executor.sock` (too
// long: deploys hang). The longest data directory is 66 bytes on Linux and 62 on macOS. Windows keeps Linux's limit: its AF_UNIX
// paths are capped at 108 bytes too.
export const maxDataDirBytes = (platform = process.platform) =>
  (platform === "darwin" ? 103 : 107) - "/.tmpXXXXXX/.executor.sock".length - "/run-XXXXXX/tmp".length;
export const MAX_DATA_DIR_BYTES = maxDataDirBytes();
/** macOS may block or kill a downloaded binary (Gatekeeper, code signing): a spawn refused with EACCES/EPERM, or SIGKILL at start. */
export const gatekeeperHint = (codeOrSignal, platform = process.platform) =>
  platform === "darwin" && ["EACCES", "EPERM", "SIGKILL"].includes(codeOrSignal)
    ? " macOS may have blocked the downloaded binary (Gatekeeper or code signing): see the macOS note in the README."
    : "";
const DEFAULTS = { startTimeoutMs: 60_000, stopGraceMs: 5_000, stopKillMs: 3_000, lockTimeoutMs: 1_000, flockCommand: "flock", pollMs: 50 };

const fail = (code, message, cause) => new ConvexBackendLifecycleError(code, message, { cause });
const wrap = (error) =>
  error instanceof ConvexBackendLifecycleError
    ? error
    : fail(error?.code === "STOP_FAILED" ? "STOP_FAILED" : "LIFECYCLE_IO_FAILED", `Convex backend lifecycle failed: ${error?.message ?? error}`, error);

/** 32 random bytes as hex, the instance secret format the backend expects. Store it with the data. */
export const generateInstanceSecret = () => randomBytes(32).toString("hex");

function settingsFrom(options) {
  const { binaryPath, dataDir, port, sitePort, instanceName, instanceSecret } = options;
  const invalid = (message) => fail("INVALID_OPTIONS", message);
  if (typeof binaryPath !== "string" || !isAbsolute(binaryPath)) throw invalid("binaryPath must be an absolute path");
  if (typeof dataDir !== "string" || !isAbsolute(dataDir)) throw fail("INVALID_DATA_DIR", "dataDir must be an absolute path");
  if (![port, sitePort].every((p) => Number.isInteger(p) && p >= 1024 && p <= 65535)) throw invalid("port and sitePort must be integers from 1024 to 65535");
  if (port === sitePort) throw invalid("port and sitePort must differ");
  if (!/^[a-z0-9][a-z0-9-]{0,62}$/.test(instanceName ?? "")) throw invalid("instanceName must be 1-63 lowercase letters, digits or hyphens");
  if (!/^[0-9a-f]{64}$/.test(instanceSecret ?? "")) throw invalid("instanceSecret must be 64 lowercase hex characters"); // never echoed
  const settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) if (options[key] !== undefined) settings[key] = options[key];
  for (const key of ["startTimeoutMs", "stopGraceMs", "stopKillMs", "lockTimeoutMs", "pollMs"]) {
    if (!Number.isFinite(settings[key]) || settings[key] <= 0) throw invalid(`${key} must be a positive number`);
  }
  return settings;
}

const assertPortFree = (port) =>
  new Promise((resolvePort, reject) => {
    const server = createServer();
    server.once("error", (error) =>
      reject(["EADDRINUSE", "EACCES"].includes(error.code) ? fail("PORT_IN_USE", `127.0.0.1:${port} is already in use`, error) : error),
    );
    server.listen({ host: "127.0.0.1", port, exclusive: true }, () => server.close(() => resolvePort()));
  });

/** Opens the backend log for appending (`0600`, never through a symlink or onto a hard-linked file), keeping one older copy past 8 MiB. */
async function openLog(dataDir) {
  const logPath = join(dataDir, DATA_DIR_LAYOUT.log);
  const [current, older] = await Promise.all([logPath, `${logPath}.1`].map((path) => lstat(path).catch(() => null)));
  if (current?.isFile() && current.size > LOG_ROTATE_BYTES && (!older || older.isFile())) await rename(logPath, `${logPath}.1`);
  const handle = await openNoFollow(logPath, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  const stats = await handle.stat(); // the opened file itself, whatever the name pointed to before
  if (ownSoleFile(stats)) return { handle, logPath, offset: stats.size };
  await handle.close();
  throw fail("INVALID_DATA_DIR", `${logPath} must be a real file with no other links of this user`);
}

/** The last lines this run wrote to the log, ANSI codes removed and the secret redacted. */
async function logTail({ logPath, offset, instanceSecret }) {
  const handle = await openNoFollow(logPath, constants.O_RDONLY | constants.O_NOFOLLOW).catch(() => null);
  if (!handle) return "";
  try {
    const { size } = await handle.stat();
    const start = Math.max(offset, size - 8192);
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(Math.max(0, size - start)), 0, Math.max(0, size - start), start);
    const text = buffer.subarray(0, bytesRead).toString("utf8").replaceAll(instanceSecret, "[redacted]");
    return text.replace(/\x1b\[[0-9;]*m/g, "").trim().split("\n").slice(-6).join("\n");
  } finally {
    await handle.close();
  }
}

/** Polls `/instance_name` on loopback until it returns this instance's name; a cancel or exit during a request wins. */
async function waitForHttpReady(state, settings, signal) {
  const deadline = Date.now() + settings.startTimeoutMs;
  const ended = new AbortController();
  state.exit.promise.then(() => ended.abort());
  const cancel = signal ? AbortSignal.any([signal, ended.signal]) : ended.signal;
  for (;;) {
    if (signal?.aborted) throw fail("ABORTED", "Backend start was cancelled", signal.reason);
    if (state.exit.settled) {
      const tail = await logTail(state);
      if (/address already in use|addrinuse|os error (98|48|10048)/i.test(tail)) throw fail("PORT_IN_USE", `The backend could not bind its ports:\n${tail}`);
      const { code, signal: sig } = state.exit.value;
      throw fail("BACKEND_EXITED", `The backend exited during start (code ${code}, signal ${sig}):${gatekeeperHint(sig)}${vcRuntimeHint(code)}\n${tail}`);
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw fail("START_TIMEOUT", `The backend did not answer within ${settings.startTimeoutMs} ms`);
    const response = await loopbackGet(state.port, "/instance_name", Math.min(1_000, remaining), cancel);
    if (signal?.aborted || state.exit.settled) continue; // decided at the top of the loop
    if (response?.status === 200) {
      if (response.body.trim() === state.instanceName) return;
      throw fail("PORT_IN_USE", `Another server answers on 127.0.0.1:${state.port}`);
    }
    await sleep(Math.min(settings.pollMs, Math.max(1, deadline - Date.now())));
  }
}

/** A running backend, from `startConvexBackend`. */
class ConvexBackend {
  #state;
  #settings;
  #unlock;
  #shutdown = null;
  #groupStopped = null;
  #stopRequested = false;
  #ended;

  constructor(state, settings, unlock, lockLost) {
    Object.assign(this, { pid: state.child.pid, dataDir: state.dataDir, logPath: state.logPath });
    Object.assign(this, { instanceName: state.instanceName, url: `http://127.0.0.1:${state.port}`, siteUrl: `http://127.0.0.1:${state.sitePort}` });
    this.#state = state;
    this.#settings = settings;
    this.#unlock = unlock;
    // Windows: the holder of the data directory's lock died (LOCK_LOST), so exclusion is gone: stop at once, never expected.
    lockLost.notify = () => this.#finish().catch(() => {});
    const { promise: ended, reject: rejectEnded } = Promise.withResolvers();
    (this.#ended = ended).catch(() => {});
    /** `{ code, signal, expected }` once the backend exited and the run was cleaned up. */
    this.exited = state.exit.promise.then(async ({ code, signal }) => {
      const expected = this.#stopRequested;
      rejectEnded(fail("BACKEND_EXITED", expected ? "The backend was stopped" : `The backend exited unexpectedly (code ${code}, signal ${signal})`));
      const cleanupError = await this.#finish().then(() => undefined, (error) => error);
      return { code, signal, expected, ...(cleanupError && !expected && { cleanupError }) };
    });
  }

  get running() {
    return this.#state.child.exitCode === null && this.#state.child.signalCode === null;
  }

  #finish() {
    const { child, runDir } = this.#state;
    const { stopGraceMs: graceMs, stopKillMs: killMs, pollMs } = this.#settings;
    this.#shutdown ??= (async () => {
      // Kept once the group is gone, so a retry after a failed cleanup never signals its (maybe reused) id again.
      this.#groupStopped ??= await stopProcessGroup(child, { graceMs, killMs, pollMs });
      await rm(runDir, { recursive: true, force: true }); // this start's own run-XXXXXX
      await this.#unlock();
      return this.#groupStopped;
    })().catch((error) => {
      this.#shutdown = null; // the lock stays held, so nothing else starts on this data; stop() may be retried
      throw wrap(error);
    });
    return this.#shutdown;
  }

  /** Stops the run (SIGTERM, SIGKILL after `stopGraceMs`), removes its state, releases the data. Idempotent. */
  async stop() {
    this.#stopRequested = true;
    const result = await this.#finish();
    const { code, signal } = await this.exited;
    return { ...result, code, signal };
  }

  /** `waitForIndexReady(probe, options)`, also ended by the backend's exit (`BACKEND_EXITED`). */
  waitForIndexes(probe, options = {}) {
    if (!this.running) return Promise.reject(fail("BACKEND_EXITED", "The backend is not running"));
    return waitForIndexReady(probe, { ...options, until: this.#ended });
  }
}

/** Starts the backend; resolves a `ConvexBackend` once `/instance_name` answers. Options and guarantees: README. */
export const startConvexBackend = (options = {}) => start(options).catch((error) => Promise.reject(wrap(error)));

async function start(options) {
  const settings = settingsFrom(options);
  const { signal } = options;
  const aborted = () => signal?.aborted && fail("ABORTED", "Backend start was cancelled", signal.reason);
  if (aborted()) throw aborted();
  const assertShortEnough = (dir) => {
    if (Buffer.byteLength(dir) > MAX_DATA_DIR_BYTES) throw fail("INVALID_DATA_DIR", `Data directory path is too long for the backend's executor socket (max ${MAX_DATA_DIR_BYTES} bytes): ${dir}`);
  };
  assertShortEnough(resolve(options.dataDir)); // before anything is written; again once symlinks are resolved
  const { dataDir } = await claimDataDir(options.dataDir);
  assertShortEnough(dataDir);
  const lockLost = { error: null, notify: null }; // Windows: LOCK_LOST stops the run (see ConvexBackend)
  const lostAbort = new AbortController();
  const assertLock = () => { if (lockLost.error) throw lockLost.error; };
  const onLost = (error) => {
    lockLost.error = error;
    lostAbort.abort(error);
    lockLost.notify?.(error);
  };
  const lockSettings = { timeoutMs: settings.lockTimeoutMs, flockCommand: settings.flockCommand, onLost };
  const unlock = await acquireFileLock(dataDir, DATA_DIR_LAYOUT.lock, lockSettings, (code, message, cause) =>
    code === "LOCK_TIMEOUT" ? fail("DATA_DIR_IN_USE", `Another backend is using ${dataDir}`, cause) : fail(code, message, cause),
  );
  const stopSettings = { graceMs: settings.stopGraceMs, killMs: settings.stopKillMs, pollMs: settings.pollMs };
  let child;
  let run;
  try {
    await assertNoPreviousRun(dataDir);
    await assertPortFree(options.port);
    await assertPortFree(options.sitePort);
    if (aborted()) throw aborted();
    assertLock();
    run = await createRun(dataDir);
    const { handle, logPath, offset } = await openLog(dataDir);
    const args = [
      "--interface", "127.0.0.1", "--port", String(options.port), "--site-proxy-port", String(options.sitePort),
      "--instance-name", options.instanceName, "--instance-secret", options.instanceSecret,
      "--local-storage", join(dataDir, DATA_DIR_LAYOUT.storage), "--disable-beacon", join(dataDir, DATA_DIR_LAYOUT.database),
    ];
    // A busy computer can pause a small query past the database's 1-second limit, which fails the whole request.
    const env = { ...childEnv({ path: options.path ?? process.env.PATH, tmpDir: run.tmpDir }), DATABASE_UDF_USER_TIMEOUT_SECONDS: "10" };
    const exit = { settled: false };
    try {
      assertLock();
      // Its own process group (POSIX), so stop reaches the Node executor it forks; Windows stops its tree. Output goes to the log.
      child = spawn(options.binaryPath, args, { cwd: dataDir, env, ...treeSpawnOptions(), stdio: ["ignore", handle.fd, handle.fd] });
      exit.promise = new Promise((resolveExit) =>
        child.once("exit", (code, sig) => resolveExit(Object.assign(exit, { settled: true, value: { code, signal: sig } }).value)),
      );
      await once(child, "spawn").catch((cause) => {
        throw fail("SPAWN_FAILED", `Could not run ${options.binaryPath}: ${cause.code ?? cause.message}${gatekeeperHint(cause.code)}`, cause);
      });
    } finally {
      await handle.close();
    }
    await recordBackendPid(run, child.pid); // names the backend for manual recovery if this process dies
    const state = { ...options, ...run, child, exit, dataDir, logPath, offset };
    const startSignal = signal ? AbortSignal.any([signal, lostAbort.signal]) : lostAbort.signal;
    await waitForHttpReady(state, settings, startSignal).catch((error) => {
      throw lockLost.error && !signal?.aborted ? lockLost.error : error;
    });
    assertLock();
    return new ConvexBackend(state, settings, unlock, lockLost);
  } catch (error) {
    // A run that cannot be stopped keeps its directory and record; later starts refuse until it is handled by hand.
    const stopError = child && (await stopProcessGroup(child, stopSettings).then(() => null, (e) => e));
    if (run && !stopError) await rm(run.runDir, { recursive: true, force: true }).catch(() => {});
    await unlock().catch((unlockError) => {
      if (!lockLost.error) throw unlockError; // a lost lock is reported by the start's own error
    });
    if (!stopError) throw error;
    throw fail("STOP_FAILED", `${stopError.message}; ${run.runDir} is kept for manual recovery. The start failed first: ${wrap(error).message}`, error);
  }
}
