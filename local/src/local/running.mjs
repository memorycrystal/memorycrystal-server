// Whether the backend on a local home's ports is that home's own, before anything sends the home's token (ILL-1635). Evidence comes
// only from the home's private runtime state and the kernel: the backend pid the lifecycle records in `backend/run-XXXXXX/owner.json`
// for each start, whether that process still runs in the home's backend directory (the lifecycle starts it there; a pid reused
// after a reboot runs elsewhere), and whether it holds the sockets listening on both stored ports on 127.0.0.1 (`/proc/<pid>/cwd`,
// `/proc/net/tcp`, `/proc/<pid>/fd`). Linux, one trusted user. It reads no command lines and signals nothing. macOS
// applies the same rule with lsof (socket-owners.mjs, ILL-1659); Windows binds the pid to this home by its command line (ILL-1661).
// A request is bound to the home (ILL-1652): `ownedConnection` connects first and sends nothing until the server end of that very
// connection is shown to be held by this home's recorded backend, so a server that replaced it after a check never gets the token.
import { once } from "node:events";
import { lstat, readdir, readFile, readlink, realpath } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { readOwnJson } from "../convex-backend/data-dir.mjs";
import { LocalInstallError } from "../convex-backend/errors.mjs";
import { HOME_LAYOUT, INSTANCE_NAME } from "./home.mjs";
import { backendState, platformAccepted, platformBackendState } from "./socket-owners.mjs";

const RUN_NAME = /^run-[A-Za-z0-9]{6}$/;

const loopback = (port) => `0100007F:${port.toString(16).toUpperCase().padStart(4, "0")}`; // 127.0.0.1 as the kernel writes it
/**
 * The TCP sockets of this network namespace as `[local, remote, state, inode]`; IPv4-mapped IPv6 addresses end the same way.
 * `/proc/net/tcp6` is absent where IPv6 is off.
 */
async function tcpSockets(files = ["/proc/net/tcp"]) {
  const rows = [];
  for (const file of files) {
    const text = await readFile(file, "utf8").catch((error) => (file.endsWith("6") && error.code === "ENOENT" ? "" : Promise.reject(error)));
    for (const line of text.split("\n").slice(1)) {
      const fields = line.trim().split(/\s+/);
      if (fields.length > 9) rows.push([fields[1], fields[2], fields[3], fields[9]]);
    }
  }
  return rows;
}

/** Inodes of the sockets listening on 127.0.0.1:`port` in this network namespace. */
export async function listeningSockets(port) {
  const local = loopback(port);
  return new Set((await tcpSockets()).filter(([address, , state]) => address === local && state === "0A").map((row) => row[3])); // 0A: LISTEN
}

/** Socket inodes `pid` holds open; none for a process of another user or one that is gone. */
async function heldSockets(pid) {
  const held = new Set();
  for (const fd of await readdir(`/proc/${pid}/fd`).catch(() => [])) {
    held.add(/^socket:\[(\d+)\]$/.exec(await readlink(`/proc/${pid}/fd/${fd}`).catch(() => ""))?.[1]);
  }
  return held;
}

/** `[{ pid, runDir }]` for every backend pid the real run directories in `dataDir` recorded (never through a link or junction). */
async function recordedRuns(dataDir) {
  const runs = [];
  for (const name of (await readdir(dataDir).catch(() => [])).filter((entry) => RUN_NAME.test(entry))) {
    const runDir = join(dataDir, name);
    if (!(await lstat(runDir).catch(() => null))?.isDirectory()) continue;
    const record = await readOwnJson(join(runDir, "owner.json")).catch(() => null);
    if (Number.isSafeInteger(record?.backendPid) && record.backendPid > 1) runs.push({ pid: record.backendPid, runDir });
  }
  return runs;
}

/** Backend pids recorded by the home's runs whose process works in the home's backend directory (a linked or stale record fails that). */
async function recordedPids(home) {
  const dataDir = join(home, HOME_LAYOUT.backend);
  const pids = [];
  for (const { pid } of await recordedRuns(dataDir)) if ((await readlink(`/proc/${pid}/cwd`).catch(() => null)) === dataDir) pids.push(pid);
  return pids;
}

/**
 * The state of `home`'s backend on `{ port, sitePort }`: `own` (with `pid`) when a process this home recorded holds both listening
 * sockets; `starting` when it holds one and the other port is still free; `stopped` when neither port listens; otherwise `other`
 * (another install started on these ports, or another program). Only `own` may receive the home's token.
 */
export async function homeBackendState(home, { port, sitePort }) {
  if (process.platform !== "linux") {
    const dataDir = join(await realpath(home).catch(() => home), HOME_LAYOUT.backend);
    return platformBackendState(process.platform, await recordedRuns(dataDir), dataDir, { port, sitePort }, INSTANCE_NAME);
  }
  const [api, site] = await Promise.all([listeningSockets(port), listeningSockets(sitePort)]);
  if (api.size === 0 && site.size === 0) return { state: "stopped" };
  const holders = [];
  for (const pid of await recordedPids(home)) {
    const held = await heldSockets(pid);
    holders.push({ pid, api: [...api].some((inode) => held.has(inode)), site: [...site].some((inode) => held.has(inode)) });
  }
  return backendState(api.size > 0, site.size > 0, holders);
}

/**
 * The server end of this process's loopback connection from local port `from` to 127.0.0.1:`port`: `{ inode }` once the server
 * accepted it ("0" before), or null once the connection is gone or closing. The IPv6 table is read only when the IPv4 one has no
 * row for it, so a dual-stack listener that took the connection is seen too.
 */
async function serverEnd(port, from) {
  const [local, remote] = [loopback(port), loopback(from)];
  let rows = [];
  for (const table of ["/proc/net/tcp", "/proc/net/tcp6"]) {
    rows = (await tcpSockets([table])).filter(([a, b]) => a.endsWith(local) && b.endsWith(remote));
    if (rows.length > 0) break;
  }
  const row = rows.find(([, , state]) => state === "01"); // 01: ESTABLISHED; a TIME_WAIT row of an earlier connection may share the ports
  return row ? { inode: row[3] } : null;
}

/** Whether a process `home` recorded, working in its backend directory, holds socket `inode`. */
async function heldByHome(home, inode) {
  for (const pid of await recordedPids(home)) if ((await heldSockets(pid)).has(inode)) return true;
  return false;
}

/** Who accepted the connection from local port `from`: `owned`, `other`, `pending` (not accepted yet) or `lost` (no such connection). */
async function accepted(home, port, from) {
  if (process.platform !== "linux") {
    const dataDir = join(await realpath(home).catch(() => home), HOME_LAYOUT.backend);
    return platformAccepted(process.platform, await recordedRuns(dataDir), dataDir, port, from, INSTANCE_NAME).catch((cause) => {
      throw new LocalInstallError("BACKEND_NOT_OWNED", `The server on 127.0.0.1:${port} could not be verified (${cause.message}); nothing was sent to it`, { cause });
    });
  }
  const end = await serverEnd(port, from);
  if (!end) return "lost";
  if (end.inode === "0") return "pending";
  return (await heldByHome(home, end.inode)) ? "owned" : "other";
}

/**
 * A connection to 127.0.0.1:`port` that `home`'s own recorded backend accepted, for `http.request`'s `createConnection`. Nothing is
 * written on it before that is shown, so another install or program that took the port after an earlier check, including one
 * that replaced the backend after a stop, receives no byte. Rejects with `BACKEND_NOT_OWNED` for another accepting process,
 * `CONNECTION_LOST` when the connection fails or closes first (the raw error is its cause), ECONNREFUSED when nothing listens. `signal`
 * bounds the wait (a server that never accepts) and cancels it. After every wait (the kernel tables, the home's records, a pause)
 * the cancel and the socket are checked again, so a socket that closed or a cancel that came meanwhile is never handed on.
 */
export async function ownedConnection(home, port, { signal } = {}) {
  signal?.throwIfAborted();
  const socket = connect({ host: "127.0.0.1", port, signal });
  let failure = null;
  // Kept for the socket's life: an error before the HTTP client takes the socket over is recorded here, never thrown at the process.
  socket.on("error", (error) => (failure ??= error));
  const lost = () => new LocalInstallError("CONNECTION_LOST", `The connection to 127.0.0.1:${port} closed before it was verified` +
    `${failure?.code ? ` (${failure.code})` : ""}; nothing was sent`, { cause: failure ?? undefined });
  const live = () => {
    signal?.throwIfAborted();
    if (failure || socket.destroyed || socket.readyState !== "open") throw lost();
  };
  try {
    await once(socket, "connect", { signal }).catch((error) => {
      if (signal?.aborted || error.code === "ECONNREFUSED") throw error; // a cancel, or nothing listens
      failure ??= error;
      throw lost(); // reset or closed while connecting
    });
    live();
    const from = socket.localPort; // read while connected: a closed socket has none
    for (let wait = 2; ; wait = Math.min(wait * 2, 50)) {
      const verdict = await accepted(home, port, from);
      live();
      if (verdict === "lost") throw lost();
      if (verdict === "owned") return socket;
      if (verdict === "other") {
        throw new LocalInstallError("BACKEND_NOT_OWNED", `The server on 127.0.0.1:${port} is not this home's Memory Crystal backend; nothing was sent to it`);
      }
      await sleep(wait, undefined, { signal });
      live(); // the connection may have been reset while it waited to be accepted
    }
  } catch (error) {
    socket.destroy();
    throw error;
  }
}
