// Clears the run records a killed container leaves behind. On a laptop such a record blocks the next start, because the
// old database process could still be running. In a container every process dies with it, so holding the database's own
// lifecycle lock is enough proof that nothing uses the data.
import { lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

const RUN_NAME = /^run-[A-Za-z0-9]{6}$/;
const LOCK_NAME = ".lifecycle.lock";

/**
 * Clears leftover `run-XXXXXX` directories of `dataDir` under its lock. Returns the names it `cleared`, and those of which
 * temporary files are `left`: they only cost disk space, so they never stop a start. Never touches the database.
 */
export async function clearLeftoverRuns(dataDir, { acquireFileLock, removeTree }, { timeoutMs = 5_000 } = {}) {
  const stats = await lstat(dataDir).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (!stats) return { cleared: [], left: [] };
  if (!stats.isDirectory()) throw new Error(`${dataDir} is not a directory`);
  const release = await acquireFileLock(dataDir, LOCK_NAME, { timeoutMs }, (code, message, cause) => Object.assign(new Error(message, { cause }), { code }));
  try {
    const cleared = [];
    const left = [];
    for (const name of (await readdir(dataDir)).filter((entry) => RUN_NAME.test(entry))) {
      const run = await lstat(join(dataDir, name));
      if (!run.isDirectory() || run.uid !== process.getuid()) continue;
      await rm(join(dataDir, name, "owner.json"), { force: true }); // the record alone blocks a start
      await removeTree(join(dataDir, name)).then(() => cleared.push(name), () => left.push(name));
    }
    return { cleared, left };
  } finally {
    await release();
  }
}
