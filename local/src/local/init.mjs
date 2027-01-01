// Account-free local install (ILL-1632): an explicit init that deploys the packaged schema and provisions a local identity,
// and a normal start that never deploys. Local path only: Docker, hosted and self-hosted installs never call this. See the README.
import { isAbsolute, join } from "node:path";
import { LocalInstallError } from "../convex-backend/errors.mjs";
import { startConvexBackend } from "../convex-backend/lifecycle.mjs";
import { acquireFileLock } from "../convex-backend/lock.mjs";
import { callFunction, deployArtifact, loopbackJson, mintAdminKey, setDeploymentEnv } from "./admin.mjs";
import { ownedConnection } from "./running.mjs";
import { DEPLOYMENT_ENV_NAMES, HOME_LAYOUT, claimHome, clearDeployed, loadInstallState, readArtifact, saveDeployed, validDeploymentEnv } from "./home.mjs";

export { DEPLOYMENT_ENV_NAMES, HOME_LAYOUT, MAX_HOME_BYTES } from "./home.mjs";
export { LocalInstallError } from "../convex-backend/errors.mjs";

const fail = (code, message, cause) => new LocalInstallError(code, message, { cause });
const IDENTITY_LABEL = "memorycrystal local";
const PROBE_SCOPE = "__memory_crystal_index_probe__"; // matches no user, so the probe reads no memory
/**
 * Fixed for every local install, applied again at each init. Vectors live only in their own table (an inline copy made every
 * memory read carry about 25 KB), access counts settle within half a minute, and the hosted cost breaker has nothing to protect.
 */
export const LOCAL_RUNTIME_ENV = {
  CRYSTAL_BACKEND: "local",
  CRYSTAL_MEMORY_VECTOR_READ_MODE: "side",
  CRYSTAL_MEMORY_INLINE_VECTORS: "retired",
  CRYSTAL_SCOPED_VECTORS_READY: "1",
  CRYSTAL_RECALL_SCOPE_VECTORS_READY: "1",
  RECALL_HYDRATION_REFS: "1",
  MC_RECALL_ACCESS_FRESHNESS_MS: "30000",
  MC_COST_BREAKER_ENABLED: "0",
};
/** Unlike `deploymentEnv`, these may change between starts: `runtimeEnv` is not stored, only applied at each init. */
const RUNTIME_ENV_NAMES = ["CRYSTAL_AUTOMATIC_CAPTURE", "CRYSTAL_TOOL_MODE", "MEMORY_CRYSTAL_NEAR_DEDUPE_THRESHOLD", "CRYSTAL_LOCAL_EXTRACTION_URL", "CRYSTAL_OAUTH_ISSUER", "CRYSTAL_OAUTH_CONSENT_URL"];
const DEFAULTS = { port: 3210, sitePort: 3211, deployTimeoutMs: 600_000, lockTimeoutMs: 1_000, indexTimeoutMs: 120_000 };

function settingsFrom(options) {
  const settings = { ...DEFAULTS };
  for (const key of Object.keys(DEFAULTS)) if (options[key] !== undefined) settings[key] = options[key];
  for (const key of ["deployTimeoutMs", "lockTimeoutMs", "indexTimeoutMs"]) {
    if (!Number.isFinite(settings[key]) || settings[key] <= 0) throw fail("INVALID_OPTIONS", `${key} must be a positive number`);
  }
  if (typeof options.binaryPath !== "string" || !isAbsolute(options.binaryPath)) throw fail("INVALID_OPTIONS", "binaryPath must be an absolute path");
  if (options.deploymentEnv !== undefined && !validDeploymentEnv(options.deploymentEnv)) {
    throw fail("INVALID_OPTIONS", `deploymentEnv may only set ${DEPLOYMENT_ENV_NAMES.join(", ")}, each to a non-empty string`);
  }
  if (Object.entries(options.runtimeEnv ?? {}).some(([name, value]) => !RUNTIME_ENV_NAMES.includes(name) || typeof value !== "string" || value === "")) {
    throw fail("INVALID_OPTIONS", `runtimeEnv may only set ${RUNTIME_ENV_NAMES.join(", ")}, each to a non-empty string`);
  }
  return settings;
}

/**
 * One real query on the vector and text search indexes recall needs, through existing internal functions; reads no memory. With
 * `home` (a normal start, ILL-1652), each probe goes only over a connection that home's recorded backend accepted.
 */
export const indexProbe = (port, adminKey, home) => async ({ signal }) => {
  const connect = home ? (bound) => ownedConnection(home, port, { signal: bound }) : undefined;
  await callFunction(port, adminKey, "crystal/memoryVectorAudit:keepMemoryVectorIndexesWarm", {}, { signal, connect });
  await callFunction(port, adminKey, "crystal/recall:searchMemoriesByText", { userId: PROBE_SCOPE, query: "readiness", limit: 1 }, { signal, connect });
};

/**
 * Stops `backend` once after `error` and rethrows `error`. If that stop fails, its STOP_FAILED (the run directory is kept for
 * manual recovery) is thrown instead, with `error` as `after`: stop is never tried again once a stop has failed.
 */
export const stopAfter = (backend, error) => backend.stop().then(() => { throw error; }, (stopError) => { throw Object.assign(stopError, { after: error }); });

/** Starts the backend for `home` with its stored instance and returns `{ backend, adminKey }`; stops it again if minting fails. */
async function startBackend(home, instance, options) {
  const backend = await startConvexBackend({
    binaryPath: options.binaryPath, dataDir: join(home, HOME_LAYOUT.backend), port: instance.port, sitePort: instance.sitePort,
    instanceName: instance.instanceName, instanceSecret: instance.instanceSecret, signal: options.signal, path: options.path,
  });
  try {
    return { backend, adminKey: await mintAdminKey(options.binaryPath, instance, options.signal) };
  } catch (error) {
    return stopAfter(backend, error);
  }
}

/** The stored identity answers the real MCP HTTP API (`/api/mcp/health` needs a valid key and a database read). */
async function verifyIdentity(sitePort, identity, signal) {
  const response = await loopbackJson(sitePort, "/api/mcp/health", {
    method: "GET", headers: { authorization: `Bearer ${identity.localToken}` }, signal,
  }).catch((cause) => Promise.reject(fail("IDENTITY_FAILED", `The local identity could not be checked: ${cause.message}`, cause)));
  if (response.status !== 200 || response.body?.ok !== true) throw fail("IDENTITY_FAILED", `The local identity was refused (HTTP ${response.status})`);
}

/** The init lock of `home`: held by init for its whole run and by startup while it validates and starts the install. */
const lockHome = (home, settings, options) =>
  acquireFileLock(home, HOME_LAYOUT.lock, { timeoutMs: settings.lockTimeoutMs, flockCommand: options.flockCommand }, (code, message, cause) =>
    code === "LOCK_TIMEOUT" ? fail("INIT_IN_PROGRESS", `Another init is running for ${home}`, cause) : fail(code, message, cause),
  );

/**
 * Initializes, or completes, an account-free local install in `home`. Safe to repeat and to retry after an interruption: the
 * instance and identity are created once and kept; the schema is deployed only when the artifact differs from the last complete
 * init; stored memories are never touched. Resolves `{ home, userId, version, deployed, url, siteUrl }`, plus a running `backend`
 * with `keepRunning` (otherwise it is stopped). The local token stays in `identity.json` and is never returned or printed.
 */
export async function initLocalMemoryCrystal(options = {}) {
  const settings = settingsFrom(options);
  const { signal } = options;
  const ports = { port: settings.port, sitePort: settings.sitePort };
  if (![ports.port, ports.sitePort].every((p) => Number.isInteger(p) && p >= 1024 && p <= 65535) || ports.port === ports.sitePort) {
    throw fail("INVALID_OPTIONS", "port and sitePort must be different integers from 1024 to 65535");
  }
  const artifact = await readArtifact(options.artifactDir);
  const home = await claimHome(options.home, { create: true });
  const unlock = await lockHome(home, settings, options);
  let unlocked = false;
  let failed = false;
  try {
    const { instance, identity, deployed: previous } = await loadInstallState(home, { ...ports, deploymentEnv: options.deploymentEnv ?? {} });
    if ((options.port !== undefined || options.sitePort !== undefined) && (instance.port !== ports.port || instance.sitePort !== ports.sitePort)) {
      throw fail("INVALID_OPTIONS", `${home} was initialized with ports ${instance.port} and ${instance.sitePort}`);
    }
    // Settings are fixed at the first init: a different value is refused here, before the backend or deployment is touched.
    const sorted = (env) => JSON.stringify(Object.entries(env).sort());
    if (options.deploymentEnv !== undefined && sorted(options.deploymentEnv) !== sorted(instance.deploymentEnv)) {
      throw fail("INVALID_OPTIONS", `${home} was initialized with other embedding settings; they cannot change (use a new home)`);
    }
    const { deploymentEnv } = instance;
    const { backend, adminKey } = await startBackend(home, instance, options);
    let result;
    try {
      await setDeploymentEnv(instance.port, adminKey, { ...LOCAL_RUNTIME_ENV, ...options.runtimeEnv, ...deploymentEnv }, signal);
      const deploy = previous?.fingerprint !== artifact.fingerprint;
      if (deploy) {
        await clearDeployed(home); // an upgrade that stops past this point is not complete; start refuses and init deploys again
        await deployArtifact({
          cliPath: artifact.cliPath, artifactDir: artifact.root, url: backend.url, adminKey,
          cliHome: join(home, HOME_LAYOUT.cli), signal, timeoutMs: settings.deployTimeoutMs,
        });
      }
      await backend.waitForIndexes(indexProbe(instance.port, adminKey), { timeoutMs: settings.indexTimeoutMs, signal });
      if (deploymentEnv.CRYSTAL_EMBEDDING_PROFILE) {
        // ILL-1633: bind the still-empty memory index to the profile's model; a repeat with the same model is a no-op.
        await callFunction(instance.port, adminKey, "crystal/memoryVectors:claimLocalEmbeddingIndex", {}, { signal }).catch((cause) =>
          Promise.reject(signal?.aborted ? fail("ABORTED", "Local init was cancelled", cause) : fail("EMBEDDING_INDEX_FAILED", `Could not claim the memory index for the embedding profile: ${cause.message}`, cause)));
      }
      const provisioned = await callFunction(instance.port, adminKey, "crystal/localAuth:upsertLocalInstallerApiKey", {
        userId: identity.userId, keyHash: identity.localTokenSha256, label: IDENTITY_LABEL, now: Date.now(),
      }, { signal }).catch((cause) => Promise.reject(signal?.aborted ? fail("ABORTED", "Local init was cancelled", cause) : fail("IDENTITY_FAILED", `Could not provision the local identity: ${cause.message}`, cause)));
      if (provisioned?.capacityPolicy !== "self_hosted_unmetered") throw fail("IDENTITY_FAILED", "The local identity was not provisioned as self-hosted");
      await verifyIdentity(instance.sitePort, identity, signal);
      if (deploymentEnv.CRYSTAL_EMBEDDING_PROFILE) {
        await callFunction(instance.port, adminKey, "crystal/embedRetry:takeUpWaitingEmbeddings", {}, { signal }).catch(() => {});
      }
      if (deploy) {
        // An install from before vectors moved out has inline copies: the backend removes them while it serves requests.
        await callFunction(instance.port, adminKey, "crystal/memoryInlineStrip:stripInlineMemoryEmbeddingsInBackground", {}, { signal });
        await saveDeployed(home, { fingerprint: artifact.fingerprint, version: artifact.version, userId: identity.userId, completedAt: Date.now() });
      }
      result = { home, userId: identity.userId, version: artifact.version, deployed: deploy, url: backend.url, siteUrl: backend.siteUrl };
    } catch (error) {
      return await stopAfter(backend, error); // awaited here: the failure is reported only after the stop, before unlocking
    }
    if (options.keepRunning) {
      unlocked = true;
      await unlock().catch((error) => stopAfter(backend, error));
      return { ...result, backend };
    }
    await backend.stop(); // outside the try: a failed stop is reported as is and never attempted a second time
    return result;
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!unlocked) await unlock().catch((error) => { if (!failed) throw error; });
  }
}

/**
 * Normal startup of an initialized install: starts the backend and waits until its indexes answer. It never deploys, sets the
 * environment or writes the identity. With `artifactDir`, an artifact that differs from the deployed one is `NEEDS_INIT`.
 * Resolves `{ home, userId, backend, url, siteUrl }` and a non-enumerable `adminKey` (in memory only, never to print); call
 * `backend.stop()` to shut down.
 */
export async function startLocalMemoryCrystal(options = {}) {
  const settings = settingsFrom(options);
  const home = await claimHome(options.home, { create: false });
  const artifact = options.artifactDir === undefined ? null : await readArtifact(options.artifactDir);
  // Hold the init lock so that an init cannot clear the completion record between this check and a ready backend.
  const unlock = await lockHome(home, settings, options);
  let unlocked = false;
  let failed = false;
  try {
    const { instance, identity, deployed } = await loadInstallState(home, null);
    if (!deployed) throw fail("NOT_INITIALIZED", `${home} has no complete init; run init first`);
    if (artifact && artifact.fingerprint !== deployed.fingerprint) {
      throw fail("NEEDS_INIT", `The artifact differs from the one deployed in ${home}; run init to deploy it`);
    }
    const live = options.ports ? { ...instance, port: options.ports.port, sitePort: options.ports.sitePort } : instance;
    const { backend, adminKey } = await startBackend(home, live, options);
    try {
      await backend.waitForIndexes(indexProbe(live.port, adminKey, home), { timeoutMs: settings.indexTimeoutMs, signal: options.signal });
    } catch (error) {
      return await stopAfter(backend, error);
    }
    unlocked = true;
    await unlock().catch((error) => stopAfter(backend, error));
    // The key this start already minted, so callers need no second keygen (the instance secret is on its command line).
    return Object.defineProperty({ home, userId: identity.userId, backend, url: backend.url, siteUrl: backend.siteUrl }, "adminKey", { value: adminKey });
  } catch (error) {
    failed = true;
    throw error;
  } finally {
    if (!unlocked) await unlock().catch((error) => { if (!failed) throw error; });
  }
}
