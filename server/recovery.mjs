// Clears the run records a killed container leaves behind. On a laptop such a record blocks the next start, because the
// old database process could still be running. In a container every process dies with it, so holding the database's own
// lifecycle lock is enough proof that nothing uses the data.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const RUN_NAME = /^run-[A-Za-z0-9]{6}$/;
const LOCK_NAME = ".lifecycle.lock";

/** Removes leftover `run-XXXXXX` directories of `dataDir` under its lock and returns their names. Never touches the database. */
export async function clearLeftoverRuns(dataDir, acquireFileLock, { timeoutMs = 5_000 } = {}) {
  const stats = await lstat(dataDir).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!stats) return [];
  if (!stats.isDirectory()) throw new Error(`${dataDir} is not a directory`);
  const release = await acquireFileLock(dataDir, LOCK_NAME, { timeoutMs }, (code, message, cause) => Object.assign(new Error(message, { cause }), { code }));
  try {
    const removed = [];
    for (const name of (await readdir(dataDir)).filter((entry) => RUN_NAME.test(entry))) {
      const run = await lstat(join(dataDir, name));
      if (!run.isDirectory() || run.uid !== process.getuid()) continue;
      await rm(join(dataDir, name), { recursive: true });
      removed.push(name);
    }
    return removed;
  } finally {
    await release();
  }
}
