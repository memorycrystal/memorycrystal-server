// Stops the process group of a backend this process spawned (detached, so the group id is the
// child's pid; its Node executor stays in it). No other process is inspected or signalled.
// Windows has no process groups: the child is spawned hidden and its tree is ended with taskkill (ILL-1661).
import { execFile } from "node:child_process";
import { setTimeout as sleep } from "node:timers/promises";
import { isWindows, powershellLines, windowsTool } from "./platform.mjs";

const childLive = (child) => child.exitCode === null && child.signalCode === null;
const stopFailed = (message) => Object.assign(new Error(message), { code: "STOP_FAILED" });

/** Spawn options for a child whose whole tree is stopped later: its own process group on POSIX, no console window on Windows. */
export const treeSpawnOptions = () => ({ detached: !isWindows(), windowsHide: true });

/** STATUS_DLL_NOT_FOUND (0xC0000135, unsigned or signed) on Windows: the Visual C++ runtime the backend needs is missing. */
export const vcRuntimeHint = (code, platform = process.platform) =>
  platform === "win32" && (code === 3221225781 || code === -1073741515)
    ? " Windows could not load a library the backend needs: install the Microsoft Visual C++ Redistributable (x64), " +
      "https://aka.ms/vs/17/release/vc_redist.x64.exe, then retry."
    : "";

/** `taskkill /PID <pid> /T` (`/F`: forced) as `{ code, output }`, its exit code and messages kept for the report. */
const taskkill = (command, pid, force) =>
  new Promise((resolveKill) =>
    execFile(command, ["/PID", String(pid), "/T", ...(force ? ["/F"] : [])], { windowsHide: true, timeout: 15_000 }, (error, stdout, stderr) =>
      resolveKill({ code: error ? (typeof error.code === "number" ? error.code : -1) : 0, output: `${stdout ?? ""}${stderr ?? ""}`.replace(/\s+/g, " ").trim().slice(0, 300) })));

/** Ends `child`'s whole tree at once (cancel paths): SIGKILL to its group on POSIX, `taskkill /T /F` on Windows while it lives. */
export function killTree(child) {
  if (!child?.pid) return;
  if (!isWindows()) {
    try { process.kill(-child.pid, "SIGKILL"); } catch {}
  } else if (childLive(child)) taskkill(windowsTool("taskkill"), child.pid, true);
}

/**
 * Windows: `taskkill /T`, then `/T /F` after `graceMs`, while the backend lives (Node holds its handle: no pid reuse). Then no child
 * may remain (orphans keep its id as parent; a failed check counts as remaining). `STOP_FAILED` keeps taskkill's codes and output.
 */
async function stopWindowsTree(child, { graceMs, killMs, pollMs }) {
  const results = [];
  for (const [force, waitMs] of [[false, graceMs], [true, killMs]]) {
    if (!childLive(child)) break;
    results.push({ force, ...(await taskkill(windowsTool("taskkill"), child.pid, force)) });
    for (const deadline = Date.now() + waitMs; childLive(child) && Date.now() < deadline; ) await sleep(pollMs);
  }
  const report = results.map((r) => `taskkill${r.force ? " /F" : ""} exit ${r.code}${r.output ? `: ${r.output}` : ""}`).join("; ") || "no taskkill";
  if (childLive(child)) throw stopFailed(`The backend's process tree ${child.pid} survived taskkill /F (${report})`);
  const left = await powershellLines(`Get-CimInstance Win32_Process -Filter 'ParentProcessId=${Number(child.pid)}' | ForEach-Object { $_.ProcessId }`)
    .catch((error) => Promise.reject(stopFailed(`Could not check what the backend ${child.pid} left running (${error.message}; ${report})`)));
  if (left.length > 0) throw stopFailed(`Processes ${left.join(", ")} the backend ${child.pid} started are still running (${report})`);
  const forced = results.find((r) => r.force);
  if (forced && ![0, 128].includes(forced.code)) throw stopFailed(`taskkill /F could not end the backend's whole tree ${child.pid} (${report})`);
  return { forced: results.some((r) => r.force || ![0, 128].includes(r.code)) };
}

function signalGroup(pgid, sig) {
  try {
    process.kill(-pgid, sig);
    return true;
  } catch (error) {
    if (error.code === "ESRCH") return false; // the group is empty
    throw error;
  }
}

/**
 * SIGTERM to `child`'s group, SIGKILL after `graceMs`, `STOP_FAILED` after `killMs`. Done once Node
 * has reaped the child and the group is empty. Once any signal finds the group empty (ESRCH) its id
 * is never signalled again: the kernel reserves it only while a member lives. Returns `{ forced }`.
 * On Windows the tree is stopped with taskkill instead (stopWindowsTree).
 */
export async function stopProcessGroup(child, { graceMs = 5_000, killMs = 3_000, pollMs = 50 } = {}) {
  if (isWindows()) return child?.pid ? stopWindowsTree(child, { graceMs, killMs, pollMs }) : { forced: false };
  let empty = !child?.pid;
  const send = (sig) => (empty ||= !signalGroup(child.pid, sig));
  const running = () => !(empty || (!childLive(child) && send(0)));
  let forced = false;
  for (const [sig, waitMs] of [["SIGTERM", graceMs], ["SIGKILL", killMs]]) {
    if (!running()) return { forced };
    forced = sig === "SIGKILL";
    send(sig);
    for (const deadline = Date.now() + waitMs; running() && Date.now() < deadline; ) await sleep(pollMs);
  }
  if (!running()) return { forced };
  throw stopFailed(`The backend's process group ${child.pid} survived SIGKILL`);
}
