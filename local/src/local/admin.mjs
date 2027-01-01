// Admin access to the local backend this process started: the admin key the binary mints from the stored instance secret,
// loopback-only admin HTTP calls, and one packaged-artifact deploy through the Convex CLI in a clean environment.
// The admin key never appears in an error message, a log or a command line; the instance secret only on the binary's (as in ILL-1631).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { lstat, mkdir, open, realpath, rm } from "node:fs/promises";
import { request } from "node:http";
import { join } from "node:path";
import { LocalInstallError } from "../convex-backend/errors.mjs";
import { childEnv, privateDirectory, processCheck, profileContained } from "../convex-backend/platform.mjs";
import { killTree, treeSpawnOptions, vcRuntimeHint } from "../convex-backend/processes.mjs";

const fail = (code, message, cause) => new LocalInstallError(code, message, { cause });
const ADMIN_KEY = /^[A-Za-z0-9._-]+\|[A-Za-z0-9]+$/;
const TAIL_BYTES = 8192;
const aborted = (signal) => signal?.aborted && fail("ABORTED", "Local init was cancelled", signal.reason);
/** How long a cancelled or timed-out child's tree may take to close its output after the kill before it is given up. */
export const KILL_WAIT = { ms: 5_000 };

/** Runs `file args` without a shell; resolves `{ code, output }` with the last output bytes, the given secrets redacted. */
async function run(file, args, { env, cwd, signal, timeoutMs, secrets }) {
  // Checked here, with no await before the listener below, so a cancel that came earlier never starts the process.
  if (signal?.aborted) throw aborted(signal);
  const child = spawn(file, args, { cwd, env, ...treeSpawnOptions(), stdio: ["ignore", "pipe", "pipe"] });
  let output = Buffer.alloc(0);
  const keep = (chunk) => (output = Buffer.concat([output, chunk]).subarray(-TAIL_BYTES));
  child.stdout.on("data", keep);
  child.stderr.on("data", keep);
  const closed = once(child, "close").catch((error) => [null, error.code]);
  // Its own process group (its tree on Windows), so a cancel also ends what it started (the CLI's esbuild service). A tree that
  // does not close its output within KILL_WAIT.ms of the kill fails with STOP_FAILED naming the surviving PID instead of hanging.
  const { promise: givenUp, reject: giveUp } = Promise.withResolvers();
  givenUp.catch(() => {});
  let killedByTimer = false;
  let giveUpTimer = null;
  const kill = () => {
    killTree(child);
    giveUpTimer ??= setTimeout(() => {
      for (const stream of [child.stdout, child.stderr]) stream.destroy();
      child.unref();
      const pid = child.pid;
      const check = pid ? `Check it with \`${processCheck(pid)}\` (process IDs and names only) and stop it if it is still running.` : "Check for any leftover child process and stop it.";
      giveUp(Object.assign(
        fail("STOP_FAILED", `Could not stop child process${pid ? ` ${pid}` : ""} within ${KILL_WAIT.ms} ms after ${killedByTimer ? "timeout" : "cancel"}`),
        { recovery: `The child process${pid ? ` (PID ${pid})` : ""} may still be running. ${check} Nothing more was signalled; your memories are kept.` },
      ));
    }, KILL_WAIT.ms);
    giveUpTimer.unref();
  };
  const timer = setTimeout(() => {
    killedByTimer = true;
    kill();
  }, timeoutMs);
  signal?.addEventListener("abort", kill, { once: true });
  try {
    const [code, sig] = await Promise.race([closed, givenUp]);
    let text = output.toString("utf8").replace(/\x1b\[[0-9;]*m/g, "");
    for (const secret of secrets) text = text.replaceAll(secret, "[redacted]");
    return { code, signal: sig, output: text.trim(), timedOut: !signal?.aborted && (killedByTimer || sig === "SIGKILL") };
  } finally {
    clearTimeout(timer);
    clearTimeout(giveUpTimer);
    signal?.removeEventListener("abort", kill);
  }
}


/** The admin key for this instance, from the verified binary itself (`keygen admin-key`); no account or network. */
export async function mintAdminKey(binaryPath, { instanceName, instanceSecret }, signal) {
  const result = await run(binaryPath, ["keygen", "admin-key", "--instance-name", instanceName, "--instance-secret", instanceSecret], {
    env: childEnv(), signal, timeoutMs: 30_000, secrets: [instanceSecret],
  });
  if (aborted(signal)) throw aborted(signal);
  const key = result.output.split("\n").at(-1)?.trim() ?? "";
  if (result.code !== 0 || !ADMIN_KEY.test(key)) throw fail("ADMIN_KEY_FAILED", `The backend could not mint an admin key (exit ${result.code ?? result.signal})${vcRuntimeHint(result.code)}`);
  return key;
}

/**
 * One JSON request to `127.0.0.1:<port>` (no proxy, no other host): `{ status, body }`; network errors reject. With `connect`
 * (`(signal) => Promise<socket>`, such as running.mjs's `ownedConnection`), the request goes only over the socket it resolves, and
 * the timeout covers both.
 */
export async function loopbackJson(port, path, { method = "POST", headers = {}, body, timeoutMs = 30_000, signal, connect } = {}) {
  const bound = AbortSignal.any([AbortSignal.timeout(timeoutMs), ...(signal ? [signal] : [])]);
  const socket = connect ? await connect(bound) : null;
  // A socket that closed, or a cancel that came, before the handoff would never settle the request: refuse both here.
  if (socket && (bound.aborted || socket.destroyed || socket.readyState !== "open")) {
    socket.destroy();
    bound.throwIfAborted();
    throw fail("CONNECTION_LOST", `The connection to 127.0.0.1:${port} closed before the request was sent; nothing was sent`);
  }
  return new Promise((resolveRequest, reject) => {
    const payload = body === undefined ? undefined : JSON.stringify(body);
    const via = socket ? { createConnection: () => socket } : { agent: false };
    const req = request(
      { host: "127.0.0.1", port, path, method, ...via, signal: bound, headers: { ...(payload && { "content-type": "application/json" }), ...headers } },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch {}
          resolveRequest({ status: res.statusCode, body: json, text: text.slice(0, 2000) });
        });
        res.on("error", reject);
      },
    );
    req.on("error", reject);
    req.end(payload);
  });
}

/** Runs a deployed function (internal ones included) as admin; rejects with the function's own error message on failure. */
export async function callFunction(port, adminKey, path, args, { signal, timeoutMs, connect } = {}) {
  const response = await loopbackJson(port, "/api/function", {
    headers: { authorization: `Convex ${adminKey}` }, body: { path, args, format: "json" }, signal, timeoutMs, connect,
  });
  if (response.body?.status === "success") return response.body.value;
  throw new Error(response.body?.errorMessage ?? `${path} failed with HTTP ${response.status}: ${response.text}`);
}

/** Sets deployment environment variables (`{ name: value }`), as `convex env set` does. */
export async function setDeploymentEnv(port, adminKey, values, signal) {
  const changes = Object.entries(values).map(([name, value]) => ({ name, value }));
  const response = await loopbackJson(port, "/api/update_environment_variables", {
    headers: { authorization: `Convex ${adminKey}` }, body: { changes }, signal,
  }).catch((cause) => Promise.reject(aborted(signal) || fail("ENV_UPDATE_FAILED", `Could not set the deployment environment: ${cause.message}`, cause)));
  if (response.status !== 200) throw fail("ENV_UPDATE_FAILED", `Could not set the deployment environment (HTTP ${response.status}): ${response.text}`);
}

/** Creates `path` (`0700`) if absent; it must be a real private directory of this user (inside the profile on Windows), never a link. */
async function privateDir(path) {
  const invalid = (message) => fail("INVALID_HOME", message);
  await profileContained(path, invalid);
  await mkdir(path, { mode: 0o700 }).catch((error) => (error.code === "EEXIST" ? undefined : Promise.reject(error)));
  const stats = await lstat(path);
  if (!privateDirectory(stats)) throw invalid(`${path} must be a private (0700) real directory of this user`);
  await profileContained(await realpath(path), invalid);
}

/**
 * Pushes the artifact's `convex/` (schema, indexes, functions) with its own Convex CLI: `convex deploy`, no typecheck and no
 * codegen, so the artifact is not modified. The CLI gets only PATH, a private HOME and TMPDIR under `cliHome`, and `CI=1`
 * (no Sentry, no prompts); the URL and admin key go in a `0600` env file, so no inherited `CONVEX_*`, login or `.env.local`
 * can redirect it, and a self-hosted target makes no version or telemetry call.
 */
export async function deployArtifact({ cliPath, artifactDir, url, adminKey, cliHome, signal, timeoutMs }) {
  return convexCli(["deploy", "--typecheck", "disable", "--codegen", "disable"], { cliPath, cwd: artifactDir, url, adminKey, cliHome, signal, timeoutMs, code: "DEPLOY_FAILED", what: "convex deploy" });
}

export async function importSnapshot({ cliPath, artifactDir, url, adminKey, cliHome, zipPath, signal, timeoutMs = 600_000 }) {
  return convexCli(["import", "--replace", "-y", "--format", "zip", zipPath], { cliPath, cwd: artifactDir, url, adminKey, cliHome, signal, timeoutMs, code: "IMPORT_FAILED", what: "convex import" });
}

async function convexCli(args, { cliPath, cwd, url, adminKey, cliHome, signal, timeoutMs, code, what }) {
  if (aborted(signal)) throw aborted(signal);
  const tmp = join(cliHome, "tmp");
  await privateDir(cliHome);
  await privateDir(tmp);
  // A new name each run, created exclusively: an existing file or link is never opened, replaced or removed.
  const envFile = join(cliHome, `deploy-${randomBytes(8).toString("hex")}.env`);
  const handle = await open(envFile, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await handle.writeFile(`CONVEX_SELF_HOSTED_URL=${url}\nCONVEX_SELF_HOSTED_ADMIN_KEY=${adminKey}\n`).finally(() => handle.close());
    const result = await run(process.execPath, [cliPath, ...args, "--env-file", envFile], {
      cwd, signal, timeoutMs, secrets: [adminKey],
      env: { ...childEnv({ path: process.env.PATH, tmpDir: tmp, home: cliHome }), CI: "1", NO_COLOR: "1" },
    });
    if (aborted(signal)) throw aborted(signal);
    if (result.timedOut) throw fail(code, `${what} did not finish within ${timeoutMs} ms:\n${result.output}`);
    if (result.code !== 0) throw fail(code, `${what} failed (exit ${result.code ?? result.signal}):\n${result.output}`);
  } finally {
    await rm(envFile, { force: true });
  }
}
