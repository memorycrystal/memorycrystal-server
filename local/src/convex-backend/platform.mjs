// What differs on Windows x64 (ILL-1661); Linux and macOS keep every owner, mode and O_NOFOLLOW check. Windows has no uid, mode
// or O_NOFOLLOW, so private state must lie, by its canonical path, inside %USERPROFILE% (ACL: the user, SYSTEM, administrators).
import { execFile } from "node:child_process";
import { lstat, open, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, win32 } from "node:path";

export const isWindows = () => process.platform === "win32";

/** A file or directory of this user. Windows has no POSIX owner: there the profile containment below decides. */
export const ownedByMe = (stats) => isWindows() || stats.uid === process.getuid();

/** A real private directory: owner and no group or other bits on POSIX; on Windows, one `profileContained` admitted. */
export const privateDirectory = (stats) => stats.isDirectory() && (isWindows() || (stats.uid === process.getuid() && !(stats.mode & 0o077)));

/**
 * Windows: the canonical form of `path`, refused (`fail(message)`) unless it lies strictly inside the canonical %USERPROFILE%.
 * A path that does not exist yet is judged by the real path of its nearest existing ancestor, so a junction or link in a parent
 * cannot lead outside before anything is created; callers check again once the directory exists. POSIX: `path` unchanged.
 */
export async function profileContained(path, fail, env = process.env) {
  if (!isWindows()) return path;
  if (!env.USERPROFILE || !win32.isAbsolute(env.USERPROFILE)) throw fail("%USERPROFILE% must be set to an absolute path");
  const root = await realpath(env.USERPROFILE);
  let existing = path;
  let real = null;
  while (!(real = await realpath(existing).catch((error) => (["ENOENT", "ENOTDIR"].includes(error.code) ? null : Promise.reject(error))))) {
    if (dirname(existing) === existing) throw fail(`${path} has no existing parent`);
    existing = dirname(existing);
  }
  const canonical = join(real, relative(existing, path));
  const rel = win32.relative(root, canonical); // case-insensitive, as Windows paths are
  if (!rel || rel === ".." || rel.startsWith("..\\") || win32.isAbsolute(rel)) {
    throw fail(`${path} must be inside your user profile ${root} (its real path is ${canonical})`);
  }
  return canonical;
}

const replaced = (path) => Object.assign(new Error(`ELOOP: ${path} is a link or was replaced while it was opened`), { code: "ELOOP" });

/** `open` that never follows a link: O_NOFOLLOW on POSIX (in `flags`); on Windows lstat first, then the opened file must be it. */
export async function openNoFollow(path, flags, mode) {
  if (!isWindows()) return open(path, flags, mode);
  const before = await lstat(path).catch((error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  if (before?.isSymbolicLink()) throw replaced(path);
  const handle = await open(path, flags, mode);
  const after = before && (await handle.stat());
  if (after && (after.ino !== before.ino || after.dev !== before.dev)) {
    await handle.close();
    throw replaced(path);
  }
  return handle;
}

/** `$XDG_<kind>_HOME`, or `~/.local/share` / `~/.cache`, on POSIX; `%LOCALAPPDATA%` on Windows. */
export function userBase(kind, env = process.env, home = homedir()) {
  if (isWindows()) return env.LOCALAPPDATA && win32.isAbsolute(env.LOCALAPPDATA) ? env.LOCALAPPDATA : join(home, "AppData", "Local");
  const xdg = env[kind === "cache" ? "XDG_CACHE_HOME" : "XDG_DATA_HOME"];
  return xdg && isAbsolute(xdg) ? xdg : kind === "cache" ? join(home, ".cache") : join(home, ".local", "share");
}

const systemRoot = () => process.env.SystemRoot || "C:\\Windows";
/** Replacements for the Windows tools below (tests only). */
export const WINDOWS_TOOLS = { taskkill: null, powershell: null };
/** `taskkill.exe` and Windows PowerShell by full path, so no PATH entry can stand in for them. */
export const windowsTool = (name) =>
  WINDOWS_TOOLS[name] ?? `${systemRoot()}\\System32\\${name === "powershell" ? "WindowsPowerShell\\v1.0\\powershell.exe" : `${name}.exe`}`;

/** The output lines of `script` in PowerShell (-EncodedCommand, errors stop it); only on exit 0 and a final END, never a failure as []. */
export function powershellLines(script) {
  const encoded = Buffer.from(`$ErrorActionPreference = 'Stop'\n[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n${script}\n'END'`, "utf16le").toString("base64");
  const args = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", encoded];
  return new Promise((resolveRun, rejectRun) =>
    execFile(windowsTool("powershell"), args, { windowsHide: true, timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      const lines = String(stdout ?? "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
      if (error || lines.pop() !== "END") rejectRun(new Error(`PowerShell failed (${error ? `exit ${error.code}` : "incomplete output"})`));
      else resolveRun(lines);
    }));
}

/** A child's whole environment. Windows also needs SystemRoot (sockets, crypto) and takes TEMP/TMP, USERPROFILE and LOCALAPPDATA. */
export function childEnv({ path, tmpDir, home } = {}) {
  if (!isWindows()) return { PATH: path ?? "/usr/bin:/bin", ...(tmpDir && { TMPDIR: tmpDir }), ...(home && { HOME: home }) };
  const profile = home ?? process.env.USERPROFILE;
  return {
    PATH: path ?? `${systemRoot()}\\System32`, SystemRoot: systemRoot(), ...(tmpDir && { TEMP: tmpDir, TMP: tmpDir }),
    ...(profile && { USERPROFILE: profile }), ...(home && { HOME: home, LOCALAPPDATA: home }),
  };
}

/** A command that lists a process by id (names only, never arguments), for recovery hints. */
export const processCheck = (pid) => (isWindows() ? `tasklist /FI "PID eq ${pid}"` : `pgrep -l -g ${pid}`);
