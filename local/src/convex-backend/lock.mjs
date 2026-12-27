import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, statfs } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { windowsTool } from "./platform.mjs";

// statfs magic numbers of network and FUSE filesystems, where flock is unreliable.
const REMOTE_FILESYSTEMS = new Set([0x6969, 0x517b, 0xff534d42, 0xfe534d42, 0xc36400, 0x5346414f, 0x1021997, 0x65735546, 0xbd00bd0]);

/**
 * macOS (ILL-1659): the same kernel flock(2) on the descriptor Node passes as fd 3, taken by the perl every macOS ships in /usr/bin
 * (python3 there may be a stub that asks for the developer tools). It polls LOCK_EX|LOCK_NB until the deadline (exit 75) and exits
 * holding nothing itself: the lock belongs to the open file, which Node keeps until it closes its descriptor or exits.
 */
const PERL_FLOCK =
  'use Fcntl qw(:flock); use Time::HiRes qw(time sleep); open(my $fh, "+<&=", 3) or exit 2; my $end = time + $ARGV[0];' +
  " until (flock($fh, LOCK_EX | LOCK_NB)) { exit 75 if time >= $end; sleep 0.05 } exit 0;";

/**
 * Windows (ILL-1661): a hidden PowerShell holds the file open with FileShare.None until its stdin closes (Node's release or exit);
 * a sharing violation is retried until the deadline (exit 75). Path, timeout and nonce come only in the environment.
 */
const POWERSHELL_LOCK = [
  "$end = [DateTime]::UtcNow.AddMilliseconds([double]$env:MC_LOCK_TIMEOUT_MS)",
  "while ($true) { try { $f = [System.IO.File]::Open($env:MC_LOCK_PATH, 'OpenOrCreate', 'ReadWrite', 'None'); break } catch {",
  "  $e = $_.Exception; if ($e.InnerException) { $e = $e.InnerException }; if ($e.HResult -ne -2147024864) { exit 1 }",
  "  if ([DateTime]::UtcNow -ge $end) { exit 75 }; Start-Sleep -Milliseconds 50 } }",
  "[Console]::Out.WriteLine('LOCKED:' + $env:MC_LOCK_NONCE); [Console]::Out.Flush(); [void][Console]::In.ReadToEnd(); $f.Dispose(); exit 0",
].join("\n");
/** How long PowerShell itself may take to start, on top of the lock timeout, before Node gives up on the handshake. */
export const LOCK_HANDSHAKE = { graceMs: 30_000 };

/**
 * Windows: the holder above. Resolves the release function once the exact token line arrived; a wrong line, an exit, or no
 * token within the timeout plus LOCK_HANDSHAKE.graceMs (the holder is then killed) fails. A holder that dies before release loses
 * the lock: `onLost(error)` is called and release rejects with `LOCK_LOST`, so exclusion is never dropped silently.
 */
async function windowsLock(lockPath, timeoutMs, command, onLost, makeError) {
  const existing = await lstat(lockPath).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (existing && !existing.isFile()) throw makeError("LOCK_UNAVAILABLE", `${lockPath} is not a regular file`);
  const nonce = randomBytes(16).toString("hex");
  const script = Buffer.from(POWERSHELL_LOCK, "utf16le").toString("base64"); // -EncodedCommand: stdin stays the holder's lifeline
  const helper = spawn(command, ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", script], {
    stdio: ["pipe", "pipe", "ignore"], windowsHide: true, detached: true, // no console: a Ctrl-C reaches Node, never the holder
    env: { ...process.env, MC_LOCK_PATH: lockPath, MC_LOCK_TIMEOUT_MS: String(Math.max(timeoutMs, 1)), MC_LOCK_NONCE: nonce },
  });
  helper.stdin.on("error", () => {}); // a holder that died is seen through its exit
  const state = { held: false, released: false, lost: null };
  const exited = new Promise((resolveExit) => {
    helper.once("error", (error) => resolveExit({ error }));
    helper.once("exit", (code) => resolveExit({ code }));
  }).then((outcome) => {
    if (!state.held || state.released) return outcome;
    state.lost = makeError("LOCK_LOST", `The PowerShell holding ${lockPath} exited (code ${outcome.code}); the lock is lost`);
    onLost?.(state.lost);
    return outcome;
  });
  let buffered = "";
  const handshake = new Promise((resolveLine) => helper.stdout.on("data", (chunk) => {
    buffered += chunk;
    const end = buffered.indexOf("\n");
    if (end >= 0 && !state.held) resolveLine(buffered.slice(0, end).trim());
  }));
  const deadline = AbortSignal.timeout(Math.max(timeoutMs, 1) + LOCK_HANDSHAKE.graceMs);
  const timedOut = new Promise((resolveTimeout) => deadline.addEventListener("abort", () => resolveTimeout({ timedOut: true }), { once: true }));
  const first = await Promise.race([handshake, exited, timedOut]);
  const locked = first === `LOCKED:${nonce}`;
  if (locked && helper.exitCode === null && helper.signalCode === null) {
    state.held = true;
    return async () => {
      if (state.lost) throw state.lost;
      state.released = true;
      helper.stdin.end(); // the holder disposes its handle and exits
      const timer = setTimeout(() => helper.kill(), 10_000);
      await exited.finally(() => clearTimeout(timer));
    };
  }
  helper.kill();
  if (first?.code === 75) throw makeError("LOCK_TIMEOUT", `${lockPath} is held by another process`);
  const why = first?.timedOut ? "gave no answer in time" : first?.error ? first.error.code ?? first.error.message : locked ? "exited at once"
    : typeof first === "string" ? `answered ${JSON.stringify(first.slice(0, 40))}` : `exited (code ${first?.code})`;
  throw makeError("LOCK_UNAVAILABLE", `PowerShell could not lock ${lockPath}: it ${why}`, first?.error);
}

/**
 * Exclusive kernel lock on Node's own descriptor of `dir/name`, taken by util-linux `flock --timeout <s> 3` (no shell); held until
 * Node closes it or exits, across namespaces. Returns the release function. Errors from `makeOwnError(code, message, cause)`:
 * `UNSUPPORTED_FILESYSTEM`, `LOCK_UNAVAILABLE` or `LOCK_TIMEOUT`.
 * macOS takes the same lock with /usr/bin/perl (PERL_FLOCK; `perlCommand` replaces it in tests). Windows holds the file with
 * PowerShell (POWERSHELL_LOCK) and also reports `LOCK_LOST` (see windowsLock). Other platforms have no lock.
 */
export async function acquireFileLock(dir, name, { timeoutMs, flockCommand = "flock", platform = process.platform, perlCommand = "/usr/bin/perl", onLost }, makeOwnError) {
  const own = new WeakSet();
  const makeError = (...args) => {
    const error = makeOwnError(...args);
    own.add(error);
    return error;
  };
  if (platform === "win32") {
    const lockPath = join(dir, name);
    return windowsLock(lockPath, timeoutMs, windowsTool("powershell"), onLost, makeError).catch((error) => {
      throw own.has(error) ? error : makeError("LOCK_UNAVAILABLE", `PowerShell could not lock ${lockPath}: ${error.message}`, error);
    });
  }
  if (platform !== "linux" && platform !== "darwin") throw makeError("LOCK_UNAVAILABLE", `No file lock is available on ${platform}`);
  const linux = platform === "linux";
  if (linux && REMOTE_FILESYSTEMS.has(Number((await statfs(dir)).type))) {
    throw makeError("UNSUPPORTED_FILESYSTEM", `${dir} must be on a local filesystem`);
  }
  if (linux) {
    const version = await promisify(execFile)(flockCommand, ["--version"], { timeout: 10_000 }).catch((cause) => {
      throw makeError("LOCK_UNAVAILABLE", `util-linux flock is required: ${cause.message}`, cause);
    });
    if (!/util-linux/.test(version.stdout)) throw makeError("LOCK_UNAVAILABLE", "util-linux flock is required");
  }
  const lockPath = join(dir, name);
  const handle = await open(lockPath, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || stats.uid !== process.getuid()) throw makeError("LOCK_UNAVAILABLE", `${lockPath} is not a regular file of this user`);
    const seconds = String(Math.max(timeoutMs, 1) / 1000);
    const [command, args] = linux
      ? [flockCommand, ["--exclusive", "--conflict-exit-code", "75", "--timeout", seconds, "3"]]
      : [perlCommand, ["-e", PERL_FLOCK, seconds]];
    const helper = spawn(command, args, { stdio: ["ignore", "ignore", "ignore", handle.fd] });
    const [code] = await once(helper, "exit");
    if (code === 75) throw makeError("LOCK_TIMEOUT", `${lockPath} is held by another process`);
    if (code !== 0) throw makeError("LOCK_UNAVAILABLE", `${linux ? "flock" : "perl flock"} could not lock ${lockPath} (exit ${code})`);
    return () => handle.close();
  } catch (error) {
    await handle.close();
    if (own.has(error)) throw error;
    throw makeError("LOCK_UNAVAILABLE", `${linux ? "flock" : "perl flock"} could not lock ${lockPath}: ${error.message}`, error);
  }
}
