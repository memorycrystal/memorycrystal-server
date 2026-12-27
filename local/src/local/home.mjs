// The private home of one account-free local install: its claim, the instance and identity created once, the deploy record,
// and the fingerprint of the packaged artifact. Nothing here is ever rewritten once valid, and nothing outside the home is read.
import { createHash, randomBytes } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, readFile, readdir, realpath, unlink } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import { readOwnJson, writeOwnJson } from "../convex-backend/data-dir.mjs";
import { LocalInstallError } from "../convex-backend/errors.mjs";
import { isWindows, openNoFollow, privateDirectory, profileContained } from "../convex-backend/platform.mjs";
import { MAX_DATA_DIR_BYTES, generateInstanceSecret } from "../convex-backend/lifecycle.mjs";

/** Names inside the home. `backend/` is the lifecycle's data directory (ILL-1631); `cli/` is the Convex CLI's private HOME. */
export const HOME_LAYOUT = Object.freeze({
  marker: ".memorycrystal-local.json",
  lock: ".init.lock",
  instance: "instance.json",
  identity: "identity.json",
  deployed: "deployed.json",
  backend: "backend",
  cli: "cli",
});
export const INSTANCE_NAME = "memorycrystal-local";
/**
 * Embedding settings (ILL-1633) an install may set on its deployment, fixed at the first init; nothing else gets in.
 * `CRYSTAL_OLLAMA_EMBEDDING_DIGEST` (ILL-1651) pins the Ollama model to the manifest digest `/api/tags` reports.
 */
export const DEPLOYMENT_ENV_NAMES = Object.freeze([
  "CRYSTAL_EMBEDDING_PROFILE", "CRYSTAL_OLLAMA_URL", "CRYSTAL_OLLAMA_EMBEDDING_MODEL", "CRYSTAL_OLLAMA_EMBEDDING_DIGEST",
]);
/** A bare lowercase sha256, as Ollama reports it; the backend checks it the same way (convex/crystal/localEmbeddings.ts). */
const OLLAMA_DIGEST = /^[0-9a-f]{64}$/;
const MARKER = { format: 1, product: "memorycrystal-local" };
const MARKER_TEMP = /^\.memorycrystal-local\.json\.[0-9a-f]{12}\.tmp$/; // left only if a claim was interrupted
/** The home's longest path is its backend data directory, which the executor socket limits (see lifecycle.mjs). */
export const MAX_HOME_BYTES = MAX_DATA_DIR_BYTES - `/${HOME_LAYOUT.backend}`.length;
const fail = (code, message, cause) => new LocalInstallError(code, message, { cause });
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

/** A stored JSON file of this user, or null when absent; anything unreadable is `STATE_INVALID` and stays untouched. */
async function readState(path) {
  return readOwnJson(path).catch((cause) => Promise.reject(fail("STATE_INVALID", `${path} is not a valid file of this user; it was left unchanged`, cause)));
}

/**
 * The real path of a private (`0700`) home of this user. With `create`, a new or empty directory is claimed with a marker;
 * a non-empty directory without the marker is refused and left alone. Without `create`, the home must already be claimed.
 */
export async function claimHome(requested, { create }) {
  if (typeof requested !== "string" || !isAbsolute(requested)) throw fail("INVALID_OPTIONS", "home must be an absolute path");
  const invalid = (message) => fail("INVALID_HOME", message);
  const dir = await profileContained(resolve(requested), invalid); // Windows: inside the profile before anything is created
  if (Buffer.byteLength(dir) > MAX_HOME_BYTES) throw fail("INVALID_HOME", `The home path is too long for the backend (max ${MAX_HOME_BYTES} bytes): ${dir}`);
  if (create) await mkdir(dir, { recursive: true, mode: 0o700 }).catch((cause) => Promise.reject(fail("INVALID_HOME", `Cannot create ${dir}: ${cause.code}`, cause)));
  const stats = await lstat(dir).catch(() => null);
  if (!stats) throw fail("NOT_INITIALIZED", `No local install at ${dir}; run init first`);
  if (!privateDirectory(stats)) {
    throw fail("INVALID_HOME", `The home must be a private (0700) real directory of this user${isWindows() ? " inside your profile" : ""}: ${dir}`);
  }
  const home = await profileContained(await realpath(dir), invalid);
  if (Buffer.byteLength(home) > MAX_HOME_BYTES) throw fail("INVALID_HOME", `The home's real path is too long for the backend (max ${MAX_HOME_BYTES} bytes): ${home}`);
  const markerPath = join(home, HOME_LAYOUT.marker);
  let marker = await readState(markerPath);
  if (!marker) {
    if (!create) throw fail("NOT_INITIALIZED", `${home} is not a Memory Crystal local install; run init first`);
    if ((await readdir(home)).some((name) => !MARKER_TEMP.test(name))) {
      throw fail("INVALID_HOME", `Refusing a non-empty directory Memory Crystal did not create: ${home}`);
    }
    marker = MARKER;
    await writeOwnJson(markerPath, marker).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      marker = await readState(markerPath); // claimed concurrently
    });
  }
  if (marker?.format !== MARKER.format || marker.product !== MARKER.product) throw fail("STATE_INVALID", `${markerPath} is not a valid marker`);
  return home;
}

/** Reads `name`, creating it once with `make()` (never replaced); `valid` decides whether a stored value can be used. */
async function loadOrCreate(home, name, make, valid) {
  const path = join(home, name);
  let value = await readState(path);
  if (!value && make) {
    value = make();
    await writeOwnJson(path, value).catch(async (error) => {
      if (error.code !== "EEXIST") throw error;
      value = await readState(path);
    });
  }
  if (value && !valid(value)) throw fail("STATE_INVALID", `${path} is not valid; it was left unchanged`);
  return value;
}

const validPort = (port) => Number.isInteger(port) && port >= 1024 && port <= 65535;
/**
 * `{ name: value }` with only the allowed names and non-empty string values, at most 2,048 bytes as stored JSON, so that
 * instance.json stays well inside the 4,096-byte limit of the state reader. A digest pin must be well formed and come
 * with the `local-ollama` profile, which is the only one that enforces it; the backend refuses anything else.
 */
export const validDeploymentEnv = (env) =>
  env !== null && typeof env === "object" && !Array.isArray(env) && Buffer.byteLength(JSON.stringify(env)) <= 2048 &&
  Object.entries(env).every(([name, value]) => DEPLOYMENT_ENV_NAMES.includes(name) && typeof value === "string" && value.length > 0) &&
  (!Object.hasOwn(env, "CRYSTAL_OLLAMA_EMBEDDING_DIGEST") ||
    (OLLAMA_DIGEST.test(env.CRYSTAL_OLLAMA_EMBEDDING_DIGEST) && env.CRYSTAL_EMBEDDING_PROFILE === "local-ollama"));
const validInstance = (value) =>
  value.format === 1 && value.instanceName === INSTANCE_NAME && /^[0-9a-f]{64}$/.test(value.instanceSecret) &&
  validPort(value.port) && validPort(value.sitePort) && value.port !== value.sitePort && validDeploymentEnv(value.deploymentEnv);
const validIdentity = (value) =>
  value.format === 1 && /^local_[0-9a-f]{24}$/.test(value.userId) && /^mc_local_[0-9a-f]{40}$/.test(value.localToken) &&
  value.localTokenSha256 === sha256(value.localToken);
const validDeployed = (value) => value.format === 1 && /^[0-9a-f]{64}$/.test(value.fingerprint) && typeof value.userId === "string";

/** The backend instance and its fixed settings (name, secret, ports, `deploymentEnv`), created from `settings` when given. */
const loadInstance = (home, settings) =>
  loadOrCreate(home, HOME_LAYOUT.instance, settings && (() => ({ format: 1, instanceName: INSTANCE_NAME, instanceSecret: generateInstanceSecret(), ...settings })), validInstance);

/** The local identity: a random user id and local API token, made on this machine and never derived from any account. */
const loadIdentity = (home, create) =>
  loadOrCreate(home, HOME_LAYOUT.identity, create && (() => {
    const localToken = `mc_local_${randomBytes(20).toString("hex")}`;
    return { format: 1, userId: `local_${randomBytes(12).toString("hex")}`, localToken, localTokenSha256: sha256(localToken), createdAt: Date.now() };
  }), validIdentity);

/** What the last complete init deployed and provisioned, or null. */
const loadDeployed = (home) => loadOrCreate(home, HOME_LAYOUT.deployed, null, validDeployed);
export const saveDeployed = (home, record) => writeOwnJson(join(home, HOME_LAYOUT.deployed), { format: 1, ...record }, true);
/** Withdraws the completion record before the deployment changes, so an interrupted upgrade never looks complete. */
export const clearDeployed = (home) => unlink(join(home, HOME_LAYOUT.deployed)).catch((error) => (error.code === "ENOENT" ? undefined : Promise.reject(error)));

/**
 * `{ instance, identity, deployed }` of a home. The instance (from `create`) and identity are made only on a fresh home, one with
 * no backend data and no completion record. Once either exists, a missing or mismatched file is `STATE_INVALID`: it is never
 * recreated, because a new identity or instance would cut the stored memories off. Recovery is manual (restore it, or use a new home).
 */
export async function loadInstallState(home, create) {
  const deployed = await loadDeployed(home);
  const fresh = !deployed && !(await lstat(join(home, HOME_LAYOUT.backend)).catch(() => null));
  const instance = await loadInstance(home, fresh && create);
  const identity = await loadIdentity(home, Boolean(fresh && create));
  const missing = !instance ? HOME_LAYOUT.instance : !identity ? HOME_LAYOUT.identity : null;
  if (missing && !fresh) {
    throw fail("STATE_INVALID", `${home} holds stored data but ${missing} is missing; it is never recreated. Restore it from a backup or use a new home`);
  }
  if (deployed && deployed.userId !== identity.userId) {
    throw fail("STATE_INVALID", `${join(home, HOME_LAYOUT.deployed)} belongs to another identity; restore the matching identity.json or use a new home`);
  }
  return { instance, identity, deployed };
}

/** Every regular file under `dir`, sorted, as `[relativePath, sha256]`; symlinks and special files are refused. */
async function hashTree(root, dir = root, out = []) {
  for (const entry of (await readdir(dir, { withFileTypes: true })).sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await hashTree(root, path, out);
    else if (entry.isFile()) {
      const handle = await openNoFollow(path, constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        out.push([path.slice(root.length + 1), sha256(await handle.readFile())]);
      } finally {
        await handle.close();
      }
    } else throw fail("INVALID_ARTIFACT", `${path} is not a regular file or directory`);
  }
  return out;
}

/** `name@version` of every package installed under `dir/node_modules`, nested ones included; a deploy bundles them. */
async function installedPackages(dir, prefix = "", out = []) {
  const modules = join(dir, "node_modules");
  for (const entry of await readdir(modules, { withFileTypes: true }).catch(() => [])) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const scoped = entry.name.startsWith("@");
    const names = scoped ? (await readdir(join(modules, entry.name), { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => `${entry.name}/${e.name}`) : [entry.name];
    for (const name of names) {
      const pkgDir = join(modules, name);
      const pkg = await readFile(join(pkgDir, "package.json"), "utf8").then(JSON.parse).catch(() => null);
      out.push(`${prefix}${name}@${typeof pkg?.version === "string" ? pkg.version : "-"}`);
      await installedPackages(pkgDir, `${prefix}${name}>`, out);
    }
  }
  return out;
}

/**
 * Checks an unpacked `scripts/package-local-backend.mjs` artifact with its runtime dependencies installed and returns its
 * version, the Convex CLI it deploys with, and a fingerprint of what a deploy pushes: the manifest version, the contents
 * of `package.json`, `convex/` and `shared/`, and the name and version of every installed package (bundled into functions).
 */
export async function readArtifact(artifactDir) {
  if (typeof artifactDir !== "string" || !isAbsolute(artifactDir)) throw fail("INVALID_OPTIONS", "artifactDir must be an absolute path");
  const root = await realpath(artifactDir).catch(() => null);
  const manifest = root && (await readFile(join(root, "manifest.json"), "utf8").then(JSON.parse).catch(() => null));
  if (manifest?.name !== "memorycrystal-local-backend" || typeof manifest.version !== "string" || !/^[0-9A-Za-z.+-]{1,128}$/.test(manifest.version)) {
    throw fail("INVALID_ARTIFACT", `${artifactDir} is not an unpacked Memory Crystal local-backend artifact`);
  }
  const cliPath = join(root, "node_modules", "convex", "bin", "main.js");
  if (!(await lstat(cliPath).catch(() => null))?.isFile()) {
    throw fail("INVALID_ARTIFACT", `${artifactDir} has no Convex CLI; install its dependencies first (npm install --omit=dev --ignore-scripts)`);
  }
  const packageJson = await readFile(join(root, "package.json")).catch(() => Buffer.alloc(0));
  const lines = [`version\0${manifest.version}\n`, `package.json\0${sha256(packageJson)}\n`];
  for (const name of (await installedPackages(root)).sort()) lines.push(`installed\0${name}\n`);
  for (const part of ["convex", "shared"]) {
    for (const [path, digest] of await hashTree(join(root, part)).catch((error) => Promise.reject(error.code === "INVALID_ARTIFACT" ? error : fail("INVALID_ARTIFACT", `Cannot read ${part}/ in ${artifactDir}: ${error.code}`, error)))) {
      lines.push(`${part}/${path}\0${digest}\n`);
    }
  }
  return { root, version: manifest.version, cliPath, fingerprint: sha256(lines.join("")) };
}
