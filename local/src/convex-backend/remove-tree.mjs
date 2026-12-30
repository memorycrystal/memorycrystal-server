// Removes a run's private directory, including what the backend unpacked there without write permission.
import { chmod, lstat, readdir, rm } from "node:fs/promises";
import { join } from "node:path";

/** Gives this user access to every real directory below `path`, top down. Links are never followed. */
async function openDirectories(path) {
  await chmod(path, 0o700);
  for (const entry of await readdir(path, { withFileTypes: true })) if (entry.isDirectory()) await openDirectories(join(path, entry.name));
}

/**
 * Deletes `path` and everything below it; a missing path is fine. The backend unpacks search indexes into read-only
 * directories, and only root may delete from those, so a refusal opens the directories and tries once more.
 */
export async function removeTree(path) {
  await rm(path, { recursive: true, force: true }).catch(async (error) => {
    if (error.code !== "EACCES" && error.code !== "EPERM") throw error;
    if (!(await lstat(path)).isDirectory()) throw error;
    await openDirectories(path);
    await rm(path, { recursive: true, force: true });
  });
}
