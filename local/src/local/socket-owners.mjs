// Ownership evidence for running.mjs on macOS (ILL-1659), where there is no /proc. The rule is Linux's: only a backend pid the
// home recorded, still working in the home's backend/ directory (the lifecycle starts it there), may hold the listening sockets or
// accept the very connection a request goes over. /usr/sbin/lsof (every macOS has it) lists the recorded pids' working directory
// and TCP sockets; whether a port listens at all is a plain connect (lsof sees only this user's processes). Evidence lsof cannot
// give is never assumed: no evidence means another server. Other platforms have no evidence at all.
// Windows (ILL-1661): one PowerShell query gives each TCP row's owning pid and each recorded pid's name, creation time and command
// line (secret redacted inside PowerShell). A recorded pid is this home's backend only if that command line ends with this home's
// instance name, storage and database and it was created inside its run's window. A failed query is no evidence, never "stopped".
import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { DATA_DIR_LAYOUT } from "../convex-backend/data-dir.mjs";
import { powershellLines } from "../convex-backend/platform.mjs";

/** The tool, by full path. Tests may point it elsewhere. */
export const TOOLS = { lsof: "/usr/sbin/lsof" };
const LOOPBACK = /^(?:127\.0\.0\.1|\[::ffff:127\.0\.0\.1\])$/;
const WINDOWS_LOOPBACK = /^(?:127\.0\.0\.1|::ffff:127\.0\.0\.1)$/;
const WINDOW_SLACK_MS = 1_000; // timer granularity between file and process timestamps

/** The state from whether each port listens and which recorded backends hold each listener (in record order). */
export function backendState(apiListens, siteListens, holders) {
  if (!apiListens && !siteListens) return { state: "stopped" };
  for (const { pid, api, site } of holders) {
    if (api && site) return { state: "own", pid };
    if ((api && !siteListens) || (site && !apiListens)) return { state: "starting" };
  }
  return { state: "other" };
}

/** `127.0.0.1:3210` (or `[::ffff:127.0.0.1]:3210`) as its port; null for any other address. */
function loopbackPort(endpoint) {
  const at = endpoint?.lastIndexOf(":") ?? -1;
  return at > 0 && LOOPBACK.test(endpoint.slice(0, at)) ? Number(endpoint.slice(at + 1)) : null;
}

/** lsof `-F pftTn` output as `Map(pid => { cwd, tcp: [{ local, remote, state }] })`, ports only for loopback ends. */
export function parseLsof(text) {
  const procs = new Map();
  let proc = null;
  let file = null;
  for (const line of text.split("\n")) {
    const [tag, value] = [line[0], line.slice(1)];
    if (tag === "p") procs.set(Number(value), (proc = { cwd: null, tcp: [], files: [] }));
    else if (!proc) continue;
    else if (tag === "f") proc.files.push((file = { fd: value }));
    else if (file && tag === "t") file.type = value;
    else if (file && tag === "n") file.name = value;
    else if (file && tag === "T" && value.startsWith("ST=")) file.state = value.slice(3);
  }
  for (const entry of procs.values()) {
    for (const { fd, type, name, state } of entry.files.splice(0)) {
      if (fd === "cwd") entry.cwd = name ?? null;
      else if ((type === "IPv4" || type === "IPv6") && state && name) {
        const [local, remote] = name.split("->");
        entry.tcp.push({ local: loopbackPort(local), remote: remote ? loopbackPort(remote) : null, state });
      }
    }
    delete entry.files;
  }
  return procs;
}

/** lsof of `pids`; exit 1 only means some pid is gone. Rejects when lsof cannot run. */
const lsofOf = (pids) =>
  pids.length === 0 ? Promise.resolve(new Map()) : new Promise((resolveRun, rejectRun) =>
    execFile(TOOLS.lsof, ["-w", "-nP", "-p", pids.join(","), "-Ts", "-FpftTn"], { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
      !error || error.code === 1 ? resolveRun(parseLsof(String(stdout))) : rejectRun(error)));

/** Get-NetTCPConnection (`T`) and Win32_Process (`P`) rows, tab-separated (see windowsQuery), as `{ tcp, procs }`. */
export function parseWindows(lines) {
  const tcp = [];
  const procs = new Map();
  for (const fields of lines.map((line) => line.split("\t"))) {
    if (fields[0] === "T" && fields.length === 7 && WINDOWS_LOOPBACK.test(fields[1])) {
      tcp.push({ local: Number(fields[2]), remote: WINDOWS_LOOPBACK.test(fields[3]) ? Number(fields[4]) : null, state: fields[5].toUpperCase(), pid: Number(fields[6]) });
    } else if (fields[0] === "P" && fields.length === 5) {
      procs.set(Number(fields[1]), { name: fields[2].toLowerCase(), startMs: Number(fields[3]), commandLine: fields[4] });
    }
  }
  return { tcp, procs };
}

/** One PowerShell query for the TCP rows of `ports` and the processes `pids`; only integers are put in the script. */
async function windowsQuery(ports, pids) {
  const row = (tag, fields) => `(@('${tag}', ${fields}) -join [char]9)`;
  const secret = "($_.CommandLine -replace '--instance-secret\\s+\\S+', '--instance-secret [redacted]')";
  return parseWindows(await powershellLines([
    `Get-NetTCPConnection | Where-Object { @(${ports.map(Number).join(",")}) -contains $_.LocalPort } | ForEach-Object { ${row("T", "$_.LocalAddress, $_.LocalPort, $_.RemoteAddress, $_.RemotePort, $_.State, $_.OwningProcess")} }`,
    pids.length === 0 ? "" : `Get-CimInstance Win32_Process -Filter '${pids.map((pid) => `ProcessId=${Number(pid)}`).join(" OR ")}' | Where-Object { $_.CreationDate } | ForEach-Object { ${row("P", `$_.ProcessId, $_.Name, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), ${secret}`)} }`,
  ].join("\n")));
}

/** A command-line argument as Node (libuv) quotes it on Windows; Windows paths hold no `"` and these never end in `\`. */
const windowsArg = (arg) => (/[ \t"]/.test(arg) ? `"${arg}"` : arg);

/**
 * Windows: whether `proc` (recorded by `run`) is this home's backend: convex-local-backend, its command line ending exactly as
 * the lifecycle starts it on `dataDir` (secret redacted), created after `run`'s directory and before its owner.json.
 */
async function windowsBackend(run, proc, dataDir, instanceName) {
  const tail = ` --instance-name ${instanceName} --instance-secret [redacted] --local-storage ${windowsArg(join(dataDir, DATA_DIR_LAYOUT.storage))}` +
    ` --disable-beacon ${windowsArg(join(dataDir, DATA_DIR_LAYOUT.database))}`;
  if (proc?.name !== "convex-local-backend.exe" || !proc.commandLine.toLowerCase().endsWith(tail.toLowerCase())) return false;
  const [dir, record] = await Promise.all([lstat(run.runDir), lstat(join(run.runDir, "owner.json"))]).catch(() => []);
  return Boolean(dir && record) && proc.startMs >= dir.birthtimeMs - WINDOW_SLACK_MS && proc.startMs <= record.mtimeMs + WINDOW_SLACK_MS;
}

/** Whether anything accepts on 127.0.0.1:`port`; the probe connection sends nothing. Errors other than a refusal count as yes. */
const listens = (port) =>
  new Promise((resolveProbe) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1_000 });
    const done = (value) => {
      socket.destroy();
      resolveProbe(value);
    };
    socket.once("connect", () => done(true)).once("timeout", () => done(true)).once("error", (error) => done(error.code !== "ECONNREFUSED"));
  });

/**
 * Evidence for the backends recorded in `dataDir` (`runs`: `[{ pid, runDir }]`): `owners`, the pids proven to be its backend, and
 * `held(pid, port, from)`: a LISTEN socket on 127.0.0.1:`port`, or with `from`, the ESTABLISHED server end of the connection from
 * local port `from`. Windows also gives `rows(port, from)`, every such socket whoever holds it.
 */
async function evidence(platform, runs, dataDir, ports, instanceName) {
  const pids = [...new Set(runs.map((run) => run.pid))];
  if (platform === "win32") {
    const { tcp, procs } = await windowsQuery(ports, pids);
    const owners = [];
    for (const run of runs) if (!owners.includes(run.pid) && (await windowsBackend(run, procs.get(run.pid), dataDir, instanceName))) owners.push(run.pid);
    const rows = (port, from) => tcp.filter((s) => s.local === port && (from === undefined ? s.state === "LISTEN" : s.state === "ESTABLISHED" && s.remote === from));
    return { owners, held: (pid, port, from) => rows(port, from).some((s) => s.pid === pid), rows };
  }
  if (platform !== "darwin") throw new Error(`no socket ownership evidence on ${platform}`);
  const procs = await lsofOf(pids);
  const owners = pids.filter((pid) => procs.get(pid)?.cwd === dataDir);
  const held = (pid, port, from) => (procs.get(pid)?.tcp ?? []).some((s) =>
    s.local === port && (from === undefined ? s.state === "LISTEN" && s.remote === null : s.state === "ESTABLISHED" && s.remote === from));
  return { owners, held };
}

/** `homeBackendState` off Linux; when lsof or PowerShell fails there is no evidence, so the state is `other`. */
export async function platformBackendState(platform, runs, dataDir, { port, sitePort }, instanceName) {
  try {
    const proof = await evidence(platform, runs, dataDir, [port, sitePort], instanceName);
    const [api, site] = await Promise.all([listens(port), listens(sitePort)]);
    return backendState(api, site, proof.owners.map((pid) => ({ pid, api: proof.held(pid, port), site: proof.held(pid, sitePort) })));
  } catch {
    return { state: "other" };
  }
}

/**
 * Who accepted this process's connection from local port `from` to 127.0.0.1:`port`: `owned` (a proven backend of the home holds
 * its server end), `pending` (macOS: not accepted yet, while a proven backend holds the listener), `lost` (Windows: no such
 * connection) or `other`. Rejects when lsof or PowerShell fails; the caller then sends nothing.
 */
export async function platformAccepted(platform, runs, dataDir, port, from, instanceName) {
  const proof = await evidence(platform, runs, dataDir, [port], instanceName);
  if (proof.owners.some((pid) => proof.held(pid, port, from))) return "owned";
  if (platform === "win32") return proof.rows(port, from).length === 0 ? "lost" : "other";
  return proof.owners.some((pid) => proof.held(pid, port)) ? "pending" : "other";
}
