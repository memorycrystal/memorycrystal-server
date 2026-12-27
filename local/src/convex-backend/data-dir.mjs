// Ownership of the data directory and each run's private state: only provably own paths are touched.
import { randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { link, lstat, mkdir, mkdtemp, readdir, realpath, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ConvexBackendLifecycleError } from "./errors.mjs";
import { isWindows, openNoFollow, ownedByMe, privateDirectory, processCheck, profileContained } from "./platform.mjs";

/** Names inside the data directory. The backend owns the database and storage; nothing here deletes them. */
export const DATA_DIR_LAYOUT = Object.freeze({
  marker: ".memorycrystal-backend.json", // written once, when an empty directory is claimed
  database: "convex_local_backend.sqlite3",
  storage: "storage",
  log: "backend.log",
  lock: ".lifecycle.lock",
  runPrefix: "run-", // run-XXXXXX/{owner.json, tmp/}: one per start, removed after its stop
});
const RUN_NAME = /^run-[A-Za-z0-9]{6}$/;
const MARKER_TEMP = /^\.memorycrystal-backend\.json\.[0-9a-f]{12}\.tmp$/; // left only if a claim was interrupted
const HEX128 = /^[0-9a-f]{32}$/;
const fail = (code, message, cause) => new ConvexBackendLifecycleError(code, message, { cause });
const mine = ownedByMe;
/** A writable file the backend or log may append to: a regular file of this user that no other name aliases. */
export const ownSoleFile = (stats) => stats.isFile() && mine(stats) && stats.nlink === 1;
const lstatOrNull = (path) => lstat(path).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
const EXCLUSIVE = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;

/** A small JSON file that must be a regular file of this user, never read through a symlink. Null if absent. */
export async function readOwnJson(path) {
  const handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NOFOLLOW).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw fail("INVALID_DATA_DIR", `${path} is not a readable regular file: ${error.code}`, error);
  });
  if (!handle) return null;
  try {
    const stats = await handle.stat();
    if (!stats.isFile() || !mine(stats) || stats.size > 4096) throw fail("INVALID_DATA_DIR", `${path} is not a file of this user`);
    return JSON.parse(await handle.readFile("utf8"));
  } finally {
    await handle.close();
  }
}

/** Publishes complete JSON as a `0600` file through a temporary name: new only (EEXIST otherwise), or with `replace` over `path`. */
export async function writeOwnJson(path, value, replace = false) {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  try {
    const handle = await openNoFollow(temp, EXCLUSIVE, 0o600);
    await handle.writeFile(JSON.stringify(value)).then(() => handle.datasync()).finally(() => handle.close());
    await (replace ? rename(temp, path) : link(temp, path)); // both atomic
  } finally {
    await unlink(temp).catch(() => {});
  }
}

/** `{ dataDir, id }` of a private directory that is new or empty (then claimed with the marker) or carries the marker. */
export async function claimDataDir(requested) {
  const invalid = (message) => fail("INVALID_DATA_DIR", message);
  const dir = await profileContained(resolve(requested), invalid); // Windows: inside the profile before anything is created
  const stats = await mkdir(dir, { recursive: true, mode: 0o700 })
    .then(() => lstat(dir))
    .catch((cause) => Promise.reject(fail("INVALID_DATA_DIR", `Data directory is unusable: ${dir}: ${cause.code}`, cause)));
  if (!privateDirectory(stats)) {
    throw fail("INVALID_DATA_DIR", `Data directory must be a private (0700) real directory of this user${isWindows() ? " inside your profile" : ""}: ${dir}`);
  }
  const dataDir = await profileContained(await realpath(dir), invalid);
  const markerPath = join(dataDir, DATA_DIR_LAYOUT.marker);
  let marker = await readOwnJson(markerPath).catch(() => Promise.reject(fail("INVALID_DATA_DIR", `${markerPath} is not a valid marker`)));
  if (!marker) {
    if ((await readdir(dataDir)).some((name) => !MARKER_TEMP.test(name))) throw fail("INVALID_DATA_DIR", `Refusing a non-empty directory Memory Crystal did not create: ${dataDir}`);
    marker = { format: 1, id: randomBytes(16).toString("hex") };
    await writeOwnJson(markerPath, marker).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      marker = await readOwnJson(markerPath); // claimed concurrently
    });
  }
  if (marker?.format !== 1 || !HEX128.test(marker.id)) throw fail("INVALID_DATA_DIR", `${markerPath} is not a valid marker`);
  // The backend follows symlinks and appends to hard links, so its paths must be its own entries, or absent.
  for (const [name, isDir] of [[DATA_DIR_LAYOUT.database, false], [DATA_DIR_LAYOUT.storage, true], [DATA_DIR_LAYOUT.log, false]]) {
    const entry = await lstatOrNull(join(dataDir, name));
    if (entry && !(isDir ? entry.isDirectory() && mine(entry) : ownSoleFile(entry))) {
      throw fail("INVALID_DATA_DIR", `${join(dataDir, name)} must be a real ${isDir ? "directory" : "file with no other links"} of this user`);
    }
  }
  return { dataDir, id: marker.id };
}

/** This start's own `run-XXXXXX/` (mkdtemp, `0700`): `owner.json`, written before spawning, and `tmp/`. */
export async function createRun(dataDir) {
  const runDir = await mkdtemp(join(dataDir, DATA_DIR_LAYOUT.runPrefix));
  const record = { format: 1, supervisorPid: process.pid, backendPid: null };
  await writeOwnJson(join(runDir, "owner.json"), record);
  await mkdir(join(runDir, "tmp"), { mode: 0o700 });
  return { runDir, tmpDir: join(runDir, "tmp"), record };
}

export const recordBackendPid = (run, pid) => writeOwnJson(join(run.runDir, "owner.json"), { ...run.record, backendPid: pid }, true);

/**
 * Refuses a start (`PREVIOUS_RUN_LEFT`) while any real `run-XXXXXX` directory of this user holds an
 * `owner.json`: a supervisor that died, a stop that failed, or a copy of a running directory. Its
 * backend may still run, so nothing is signalled, read beyond the record or deleted; the message
 * explains the manual recovery. A run directory without a record never spawned a backend and is ignored.
 */
export async function assertNoPreviousRun(dataDir) {
  for (const name of (await readdir(dataDir)).filter((entry) => RUN_NAME.test(entry))) {
    const runDir = join(dataDir, name);
    const stats = await lstatOrNull(runDir);
    if (!stats?.isDirectory() || !mine(stats) || !(await lstatOrNull(join(runDir, "owner.json")))) continue;
    const record = await readOwnJson(join(runDir, "owner.json")).catch(() => null);
    const pid = Number.isInteger(record?.backendPid) && record.backendPid > 1 ? record.backendPid : null;
    const check = pid ? `Check its process group with \`${processCheck(pid)}\` (process IDs and names only; it may be unrelated if the machine restarted), stop it if it is that backend, ` : "Make sure no backend of it is running, ";
    throw fail("PREVIOUS_RUN_LEFT", `An earlier start left ${runDir}, and its backend may still be running; nothing was signalled or deleted. ${check}then delete ${runDir} by hand.`);
  }
}
