import { createHash, randomUUID } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { access, chmod, lstat, mkdir, open, realpath, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import { ConvexBackendCacheError } from "./errors.mjs";
import { acquireFileLock } from "./lock.mjs";
import { isWindows, openNoFollow, profileContained, userBase } from "./platform.mjs";
import { CONVEX_BACKEND_RELEASE, detectHost, releaseAssetUrl, resolveTarget } from "./release.mjs";
import { extractZipEntry } from "./zip.mjs";

export { ConvexBackendCacheError } from "./errors.mjs";
export * from "./release.mjs";

// The installer owns exactly these two names. The lock file is never deleted; the work dir
// is emptied and used only while Node holds the lock on it.
const LOCK_FILE = ".install.lock";
const WORK_DIR = ".installer";
const DEFAULTS = { downloadTimeoutMs: 15 * 60_000, lockTimeoutMs: 20 * 60_000, flockCommand: "flock" };

/** `$XDG_CACHE_HOME/memorycrystal/convex-backend`, falling back to `~/.cache` (`%LOCALAPPDATA%` on Windows). */
export function defaultCacheDir(env = process.env, home = homedir()) {
  return join(userBase("cache", env, home), "memorycrystal", "convex-backend");
}

async function checkFile(path, pin, executable) {
  let handle;
  try {
    handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NOFOLLOW); // never follow a planted symlink
  } catch (error) {
    if (["ENOENT", "ELOOP", "ENOTDIR", "EACCES", "EPERM"].includes(error.code)) return `${path}: ${error.code}`;
    throw error;
  }
  try {
    const stats = await handle.stat();
    if (!stats.isFile()) return `${path}: not a regular file`;
    if (stats.size !== pin.size) return `${path}: size ${stats.size}, expected ${pin.size}`;
    if (executable && !(await access(path, constants.X_OK).then(() => true, () => false))) {
      return `${path}: not executable by this user`;
    }
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk);
    return hash.digest("hex") === pin.sha256 ? null : `${path}: sha256 mismatch`;
  } finally {
    await handle.close();
  }
}

async function isRealDirectory(path) {
  try {
    const stats = await lstat(path);
    return stats.isDirectory() && !stats.isSymbolicLink();
  } catch (error) {
    if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
    throw error;
  }
}

/**
 * Re-hashes a cache entry against the pins. Returns `{ ok: true, binaryPath, licensePath }`
 * or `{ ok: false, reason }`. Never writes and never touches the network.
 */
export async function inspectCacheEntry(cacheDir, release, target) {
  const versionDir = join(cacheDir, release.version);
  const entryDir = join(versionDir, target.key);
  if (!(await isRealDirectory(versionDir)) || !(await isRealDirectory(entryDir))) {
    return { ok: false, reason: `${entryDir}: missing` };
  }
  const binaryPath = join(entryDir, target.binary.name);
  const licensePath = join(entryDir, release.license.name);
  const problem = (await checkFile(licensePath, release.license, false)) ?? (await checkFile(binaryPath, target.binary, true));
  return problem ? { ok: false, reason: problem } : { ok: true, binaryPath, licensePath };
}

async function prepareCacheDir(cacheDir) {
  if (typeof cacheDir !== "string" || !isAbsolute(cacheDir)) {
    throw new ConvexBackendCacheError("INVALID_CACHE_DIR", `Cache directory must be an absolute path: ${cacheDir}`);
  }
  const invalid = (message) => new ConvexBackendCacheError("INVALID_CACHE_DIR", message);
  const dir = await profileContained(resolve(cacheDir), invalid); // Windows: inside the profile before anything is created
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    if (await isRealDirectory(dir)) return await profileContained(await realpath(dir), invalid);
  } catch (cause) {
    if (cause instanceof ConvexBackendCacheError) throw cause;
    throw new ConvexBackendCacheError("INVALID_CACHE_DIR", `Cache directory is unusable: ${dir}: ${cause.code}`, { cause });
  }
  throw new ConvexBackendCacheError("INVALID_CACHE_DIR", `Cache directory is not a real directory: ${dir}`);
}

/** Moves a cache path into the installer's work dir, then deletes it. rm never follows symlinks. */
async function discard(workDir, path) {
  const aside = join(workDir, `trash-${randomUUID()}`);
  try {
    await rename(path, aside);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  await rm(aside, { recursive: true, force: true });
}

/**
 * One installer at a time per cache directory: the kernel lock on `.install.lock`
 * (see `acquireFileLock`). Returns the function that releases it.
 */
async function acquireLock(cacheDir, settings, onLost) {
  return acquireFileLock(cacheDir, LOCK_FILE, { timeoutMs: settings.lockTimeoutMs, flockCommand: settings.flockCommand, onLost }, (code, message, cause) => {
    if (code === "LOCK_TIMEOUT") message = `Another install is using ${cacheDir}; try again later.`;
    if (code === "UNSUPPORTED_FILESYSTEM") message = `The cache must be on a local filesystem: ${cacheDir}`;
    return new ConvexBackendCacheError(code, message, { cause });
  });
}

/** Streams a pinned asset to `dest` (created exclusively), enforcing its size and sha256. */
async function downloadVerified(fetchImpl, url, dest, pin, timeoutMs, signal) {
  let response;
  const downloadSignal = signal ? AbortSignal.any([AbortSignal.timeout(timeoutMs), signal]) : AbortSignal.timeout(timeoutMs);
  const reject = async (code, message, cause) => {
    await response?.body?.cancel().catch(() => {});
    if (signal?.aborted) throw signal.reason;
    throw new ConvexBackendCacheError(code, message, { cause });
  };
  try {
    response = await fetchImpl(url, { redirect: "follow", signal: downloadSignal });
  } catch (cause) {
    return reject("DOWNLOAD_FAILED", `Could not download ${url}: ${cause.message}`, cause);
  }
  if (!response.ok || !response.body) return reject("DOWNLOAD_FAILED", `Could not download ${url}: HTTP ${response.status}`);
  if (response.url && !response.url.startsWith("https://")) {
    return reject("DOWNLOAD_FAILED", `Refusing non-HTTPS download from ${response.url}`);
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) !== pin.size) {
    return reject("SIZE_MISMATCH", `${pin.name}: server declared ${declared} bytes, pinned ${pin.size}`);
  }
  const hash = createHash("sha256");
  let size = 0;
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      size += chunk.length;
      if (size > pin.size) {
        return callback(new ConvexBackendCacheError("SIZE_MISMATCH", `${pin.name}: more than the pinned ${pin.size} bytes`));
      }
      hash.update(chunk);
      callback(null, chunk);
    },
  });
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(dest, { flags: "wx", mode: 0o600 }), { signal: downloadSignal });
  } catch (cause) {
    if (signal?.aborted) throw signal.reason;
    if (cause instanceof ConvexBackendCacheError) throw cause;
    throw new ConvexBackendCacheError("DOWNLOAD_FAILED", `Download of ${pin.name} was interrupted: ${cause.message}`, { cause });
  }
  if (size !== pin.size) throw new ConvexBackendCacheError("SIZE_MISMATCH", `${pin.name}: got ${size} bytes, pinned ${pin.size}`);
  if (hash.digest("hex") !== pin.sha256) {
    throw new ConvexBackendCacheError("CHECKSUM_MISMATCH", `${pin.name}: sha256 does not match the pinned release digest`);
  }
}

/** FlushFileBuffers needs write access, so Windows flushes through "r+"; a directory cannot be flushed there (NTFS journals renames). */
async function fsyncPath(path, directory = false) {
  if (directory && isWindows()) return;
  const handle = await open(path, isWindows() ? "r+" : "r");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function stageInstall(staging, release, target, fetchImpl, timeoutMs, signal, assertLock) {
  // The licence is verified before the binary is fetched.
  const licensePath = join(staging, release.license.name);
  await downloadVerified(fetchImpl, releaseAssetUrl(release, release.license.name), licensePath, release.license, timeoutMs, signal);
  assertLock();
  const zipPath = join(staging, `${randomUUID()}.zip`);
  await downloadVerified(fetchImpl, releaseAssetUrl(release, target.asset.name), zipPath, target.asset, timeoutMs, signal);
  assertLock();
  const binaryPath = join(staging, target.binary.name);
  const { sha256 } = await extractZipEntry(zipPath, target.binary.name, binaryPath, target.binary.size);
  assertLock();
  await rm(zipPath, { force: true });
  if (sha256 !== target.binary.sha256) {
    throw new ConvexBackendCacheError("CHECKSUM_MISMATCH", `${target.binary.name}: extracted sha256 does not match the pin`);
  }
  for (const [path, mode] of [[binaryPath, 0o755], [licensePath, 0o644], [staging, 0o755]]) {
    assertLock();
    await chmod(path, mode);
  }
  for (const path of [binaryPath, licensePath, staging]) {
    assertLock();
    await fsyncPath(path, path === staging);
  }
}

/** Atomically renames the staged entry into place, replacing only an entry that fails verification. */
async function publish(cacheDir, workDir, staging, release, target, assertLock) {
  const versionDir = join(cacheDir, release.version);
  assertLock();
  if (!(await isRealDirectory(versionDir))) {
    assertLock();
    await discard(workDir, versionDir);
    assertLock();
    await mkdir(versionDir, { mode: 0o700 }).catch((error) => {
      if (error.code !== "EEXIST") throw error;
    });
  }
  const entryDir = join(versionDir, target.key);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assertLock();
    try {
      await rename(staging, entryDir);
      await fsyncPath(versionDir, true);
      return;
    } catch (error) {
      // Windows refuses a rename over an existing directory with EPERM.
      if (!["EEXIST", "ENOTEMPTY", "ENOTDIR", ...(isWindows() ? ["EPERM"] : [])].includes(error.code)) throw error;
    }
    assertLock();
    if ((await inspectCacheEntry(cacheDir, release, target)).ok) return; // a valid entry is kept
    assertLock();
    await discard(workDir, entryDir);
  }
  throw new ConvexBackendCacheError("PUBLISH_FAILED", `Could not publish ${entryDir}`);
}

/**
 * Returns a verified local Convex backend binary, downloading the pinned release only
 * when the cache has no valid copy. A valid cached copy is re-hashed and reused with no
 * network access. Nothing is written outside `cacheDir`.
 *
 * @param {object} [options]
 * @param {string} [options.cacheDir] absolute path (default `defaultCacheDir()`)
 * @param {typeof fetch} [options.fetch] used only when a download is needed
 * @returns {Promise<{binaryPath: string, licensePath: string, version: string, target: string, installed: boolean}>}
 */
export async function ensureConvexBackend(options = {}) {
  try {
    return await ensureVerified(options);
  } catch (cause) {
    if (cause instanceof ConvexBackendCacheError) throw cause;
    throw new ConvexBackendCacheError("CACHE_IO_FAILED", `Convex backend cache failed: ${cause.message}`, { cause });
  }
}

async function ensureVerified(options) {
  const release = options.release ?? CONVEX_BACKEND_RELEASE;
  const target = resolveTarget(release, options.host ?? detectHost()); // before any disk or network use
  const settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) if (options[key] !== undefined) settings[key] = options[key];
  const cacheDir = await prepareCacheDir(options.cacheDir ?? defaultCacheDir());
  const done = ({ binaryPath, licensePath }, installed) => ({
    binaryPath, licensePath, version: release.version, target: target.key, installed,
  });

  const cached = await inspectCacheEntry(cacheDir, release, target);
  if (cached.ok) return done(cached, false);

  const lockLost = { error: null };
  const lostAbort = new AbortController();
  const assertLock = () => { if (lockLost.error) throw lockLost.error; };
  const unlock = await acquireLock(cacheDir, settings, (error) => {
    lockLost.error = error;
    lostAbort.abort(error);
  }); // held for every change below, cleanup included
  let failed = false;
  try {
    assertLock();
    const current = await inspectCacheEntry(cacheDir, release, target);
    if (current.ok) return done(current, false);
    const workDir = join(cacheDir, WORK_DIR);
    assertLock();
    await rm(workDir, { recursive: true, force: true }); // a killed install's leftovers; we hold the lock
    const staging = join(workDir, "staging");
    assertLock();
    await mkdir(staging, { recursive: true, mode: 0o700 });
    try {
      await stageInstall(staging, release, target, options.fetch ?? globalThis.fetch, settings.downloadTimeoutMs, lostAbort.signal, assertLock);
      await publish(cacheDir, workDir, staging, release, target, assertLock);
    } finally {
      if (!lockLost.error) await rm(workDir, { recursive: true, force: true }); // never touch shared workDir once ownership is lost
    }
    assertLock();
    const installed = await inspectCacheEntry(cacheDir, release, target);
    if (!installed.ok) throw new ConvexBackendCacheError("PUBLISH_FAILED", `Installed entry is invalid: ${installed.reason}`);
    return done(installed, true);
  } catch (error) {
    failed = true;
    throw lockLost.error ?? error;
  } finally {
    await unlock().catch((error) => { if (!failed) throw error; });
  }
}
