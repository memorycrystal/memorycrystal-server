// Runs one private Memory Crystal in one container: embeddings (Ollama), the database (Convex's own backend), the MCP bridge and
// the gateway. If any of them stops, everything stops in order and the process exits 1, so the platform restarts it cleanly.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { request } from "node:http";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as sleep } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { assertPinnedDigest, checkModelName, checkOllama, DEFAULT_OLLAMA_MODEL } from "../local/src/cli/ollama.mjs";
import { readOwnJson, writeOwnJson } from "../local/src/convex-backend/data-dir.mjs";
import { ensureConvexBackend } from "../local/src/convex-backend/index.mjs";
import { acquireFileLock } from "../local/src/convex-backend/lock.mjs";
import { removeTree } from "../local/src/convex-backend/remove-tree.mjs";
import { callFunction, mintAdminKey, setDeploymentEnv } from "../local/src/local/admin.mjs";
import { HOME_LAYOUT, initLocalMemoryCrystal } from "../local/src/local/init.mjs";
import { ConfigError, INTERNAL_PORTS, readConfig } from "./config.mjs";
import { createGateway } from "./gateway.mjs";
import { MOVE_JOURNAL, claimedSide, moveSearchModel, moveTarget, requestedSearchModel } from "./model-move.mjs";
import { createModelQueue } from "./model-queue.mjs";
import { OFF_MESSAGE } from "./oauth.mjs";
import { createProviderProxy } from "./provider-proxy.mjs";
import { clearLeftoverRuns } from "./recovery.mjs";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const OLLAMA_ROOT = "/opt/ollama";
/** The model a new server starts with. Afterwards only the owner changes it, with MEMORY_CRYSTAL_SEARCH_MODEL. */
const NEW_SERVER_MODEL = "embeddinggemma:300m-qat-q8_0";
/** The model behind its queue, so a recall never waits for a burst of saves. */
const OLLAMA_URL = `http://127.0.0.1:${INTERNAL_PORTS.ollama}`;
const log = (message) => console.log(`[memory-crystal] ${message}`);

const stopping = new AbortController();
const children = [];
let backend = null;
let server = null;
let shutdown = null;

/** The model logs dozens of lines at each start and ten more for every text, which buries everything else. Only trouble, and
 * the number of threads it computes with, is kept. */
const isModelNoise = (line) => /^\[GIN\].*\| 200 \|/.test(line) ||
  !/^\[GIN\]|level=(?:WARN|ERROR|FATAL)|system_info: n_threads = |\b(?:error|panic|fatal|fail(?:ed|ure)?|killed|out of memory|unable)\b/i.test(line);

/** Starts a service with only the environment it needs: never the owner's key. An exit nobody asked for ends the whole server. */
function startChild(name, command, args, env, isNoise = null) {
  const output = isNoise ? "pipe" : "inherit";
  const child = spawn(command, args, { stdio: ["ignore", output, output], env: { PATH: process.env.PATH, HOME: process.env.HOME, ...env } });
  if (isNoise) {
    for (const [from, to] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      createInterface({ input: from }).on("line", (line) => { if (!isNoise(line)) to.write(`${line}\n`); });
    }
  }
  const exited = new Promise((resolve) => {
    child.once("error", (error) => resolve(error.message));
    child.once("exit", (code, signal) => resolve(`code ${code}, signal ${signal}`));
  });
  exited.then((how) => { if (!stopping.signal.aborted) stop(1, `${name} stopped (${how})`); });
  children.push({ child, exited });
}

function stop(exitCode, reason) {
  return (shutdown ??= (async () => {
    log(`Stopping: ${reason}`);
    stopping.abort();
    process.exitCode = exitCode;
    setTimeout(() => process.exit(1), 25_000).unref(); // the platform kills the container after about 30 s anyway
    if (server?.listening) {
      server.close();
      server.closeIdleConnections();
      setTimeout(() => server.closeAllConnections(), 5_000).unref();
      await Promise.race([once(server, "close"), sleep(6_000)]);
    }
    await starting.catch(() => {}); // an aborted start stops its own database
    await Promise.race([moving, sleep(5_000)]);
    await backend?.stop().catch((error) => { process.exitCode = 1; log(`The database did not stop cleanly: ${error.message}`); });
    for (const { child, exited } of children) {
      child.kill("SIGTERM");
      await Promise.race([exited, sleep(5_000).then(() => child.kill("SIGKILL"))]);
    }
    process.exit();
  })());
}

async function waitFor(what, check, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    stopping.signal.throwIfAborted();
    try { return await check(); } catch (error) {
      if (Date.now() > deadline) throw new Error(`${what} did not become ready: ${error.message}`);
    }
    await sleep(300);
  }
}

const bridgeHealthy = () => new Promise((resolve, reject) => {
  const req = request({ host: "127.0.0.1", port: INTERNAL_PORTS.bridge, path: "/health", timeout: 2_000 }, (res) => {
    res.resume();
    if (res.statusCode === 200) resolve(); else reject(new Error(`HTTP ${res.statusCode}`));
  });
  req.on("timeout", () => req.destroy(new Error("timeout")));
  req.on("error", reject);
  req.end();
});

/** The database program comes from Convex's own release, checked against a pinned hash, and is kept on the volume. */
async function databaseProgram(cacheDir) {
  for (let attempt = 1; ; attempt++) {
    stopping.signal.throwIfAborted();
    try { return await ensureConvexBackend({ cacheDir }); } catch (error) {
      if (attempt === 5 || error.code !== "DOWNLOAD_FAILED") throw error;
      log(`Download attempt ${attempt} failed (${error.message}); trying again`);
      await sleep(attempt * 5_000, undefined, { signal: stopping.signal });
    }
  }
}

async function start(config, state) {
  startChild("ollama", join(OLLAMA_ROOT, "bin/ollama"), ["serve"], {
    OLLAMA_HOST: `127.0.0.1:${INTERNAL_PORTS.model}`, OLLAMA_MODELS: join(OLLAMA_ROOT, "models"),
    OLLAMA_NO_CLOUD: "1", OLLAMA_NOPRUNE: "1", OLLAMA_NUM_PARALLEL: "1", OLLAMA_MAX_LOADED_MODELS: "1",
    // Without this the model starts a thread per CPU of the host (48 on Railway), and one short embedding takes most of a minute.
    // Several threads wait for each other by spinning: on a busy shared host four of them used ten times the CPU and were slower.
    LLAMA_ARG_THREADS: "1",
  }, isModelNoise);
  const modelQueue = createModelQueue({ target: INTERNAL_PORTS.model });
  modelQueue.once("error", (error) => stop(1, `the model queue failed: ${error.message}`));
  modelQueue.listen(INTERNAL_PORTS.ollama, "127.0.0.1");
  if (config.extraction.key) {
    const proxy = createProviderProxy({ apiKey: config.extraction.key, dailyLimit: config.extraction.dailyLimit, usageFile: join(config.home, "extraction-usage.json"), log });
    proxy.server.once("error", (error) => stop(1, `the AI provider proxy failed: ${error.message}`));
    proxy.server.listen(INTERNAL_PORTS.provider, "127.0.0.1");
    state.extraction = proxy.status;
    log(`Automatic memories are on: saved conversations go to OpenRouter, at most ${config.extraction.dailyLimit} calls a day`);
  } else if (config.extraction.problem) log(`Automatic memories are off: ${config.extraction.problem}`);
  if (config.container) {
    const { cleared, left } = await clearLeftoverRuns(join(config.home, HOME_LAYOUT.backend), { acquireFileLock, removeTree });
    if (left.length > 0) log(`Could not delete the temporary files of an earlier run (${left.join(", ")}). They only use disk space.`);
    if (cleared.length + left.length > 0) log("The last container did not stop cleanly; cleared its run record. Memories are untouched.");
  }
  log("Preparing the database program");
  const { binaryPath } = await databaseProgram(config.cacheDir);

  const instancePath = join(config.home, HOME_LAYOUT.instance);
  const journalPath = join(config.home, MOVE_JOURNAL);
  const requested = requestedSearchModel();
  let instance = await readFile(instancePath, "utf8").then(JSON.parse, (error) => (error.code === "ENOENT" ? null : Promise.reject(error)));
  const journal = await readOwnJson(journalPath);
  const embedding = async (model, pinned) => {
    log(`Checking the embedding model (${model})`);
    await waitFor("Ollama", () => checkOllama(OLLAMA_URL, model), 60_000);
    const { digest } = await checkOllama(OLLAMA_URL, model, { embed: true });
    if (pinned) assertPinnedDigest(model, pinned, digest);
    return { model, digest };
  };
  const saveModel = async ({ model, digest }) => {
    instance = { ...instance, deploymentEnv: { ...instance.deploymentEnv, CRYSTAL_OLLAMA_EMBEDDING_MODEL: model, CRYSTAL_OLLAMA_EMBEDDING_DIGEST: digest } };
    await writeOwnJson(instancePath, instance, true);
  };
  const init = async () => {
    const env = instance?.deploymentEnv;
    const { model, digest } = await embedding(instance ? checkModelName(env?.CRYSTAL_OLLAMA_EMBEDDING_MODEL ?? DEFAULT_OLLAMA_MODEL) : requested ?? NEW_SERVER_MODEL, env?.CRYSTAL_OLLAMA_EMBEDDING_DIGEST);
    log("Starting the database (the first start, or an update, takes a minute or two)");
    return initLocalMemoryCrystal({
      home: config.home, binaryPath, artifactDir: join(root, "backend"), keepRunning: true, signal: stopping.signal,
      port: INTERNAL_PORTS.backend, sitePort: INTERNAL_PORTS.site,
      deploymentEnv: {
        CRYSTAL_EMBEDDING_PROFILE: "local-ollama", CRYSTAL_OLLAMA_URL: OLLAMA_URL,
        CRYSTAL_OLLAMA_EMBEDDING_MODEL: model, CRYSTAL_OLLAMA_EMBEDDING_DIGEST: digest,
      },
      runtimeEnv: {
        // The wake briefing depends on both: nothing records conversations here, and hybrid mode names other tools.
        CRYSTAL_AUTOMATIC_CAPTURE: "off", CRYSTAL_TOOL_MODE: config.toolMode ?? "classic",
        // Only finds candidates: sameMemory.ts then demands the same title and text.
        MEMORY_CRYSTAL_NEAR_DEDUPE_THRESHOLD: "0.8",
        CRYSTAL_LOCAL_EXTRACTION_URL: config.extraction.key ? `http://127.0.0.1:${INTERNAL_PORTS.provider}` : "off",
        CRYSTAL_OAUTH_ISSUER: config.publicUrl ?? "off",
        CRYSTAL_OAUTH_CONSENT_URL: config.publicUrl ? `${config.publicUrl}/oauth/consent` : "off",
      },
    });
  };
  const result = await init().catch(async (error) => {
    // A move stopped between claiming the index for its new model and recording that model here: the index names the other one.
    const other = claimedSide(journal, error);
    if (!other) throw error;
    await saveModel(other);
    return init();
  });
  instance = JSON.parse(await readFile(instancePath, "utf8"));
  backend = result.backend;
  backend.exited.then(({ expected, code, signal }) => { if (!expected) stop(1, `the database stopped (code ${code}, signal ${signal})`); });
  if (result.deployed) log(`Installed Memory Crystal ${result.version}`);

  startChild("mcp bridge", process.execPath, [join(root, "mcp/dist/index.js")], {
    HOST: "127.0.0.1", PORT: String(INTERNAL_PORTS.bridge), MEMORY_CRYSTAL_API_URL: result.siteUrl, NODE_ENV: "production",
    CRYSTAL_EXECUTE_TIMEOUT_MS: "20000", // one shared CPU: several calls at the same moment wait for each other
    MCP_CALLER_VERIFIED: "1", // the gateway checked the key, and nothing outside this container reaches the bridge
    ...(config.toolMode && { CRYSTAL_TOOL_MODE: config.toolMode }),
  });
  await waitFor("The MCP bridge", bridgeHealthy, 30_000);

  state.token = JSON.parse(await readFile(join(config.home, HOME_LAYOUT.identity), "utf8")).localToken;
  state.ready = true;
  log("Ready");

  const current = instance.deploymentEnv.CRYSTAL_OLLAMA_EMBEDDING_MODEL;
  const target = moveTarget({ requested, current, journal });
  if (!target) return;
  const from = journal?.phase !== "running" ? { model: current, digest: instance.deploymentEnv.CRYSTAL_OLLAMA_EMBEDDING_DIGEST }
    : journal.to.model === target ? journal.from : journal.to;
  const to = await embedding(target, [journal?.from, journal?.to].find((side) => side?.model === target)?.digest);
  const adminKey = await mintAdminKey(binaryPath, instance, stopping.signal);
  const move = {
    from, to, saveModel, log, signal: stopping.signal,
    call: (path, args) => callFunction(INTERNAL_PORTS.backend, adminKey, path, args, { signal: stopping.signal, timeoutMs: 600_000 }),
    setEnv: (values) => setDeploymentEnv(INTERNAL_PORTS.backend, adminKey, values, stopping.signal),
    writeJournal: (record) => writeOwnJson(journalPath, record, true),
  };
  moving = (async () => {
    for (;;) {
      try { return await moveSearchModel(move); } catch (error) {
        if (stopping.signal.aborted) return;
        log(`The move to ${to.model} stopped (${error.message}); trying again in a minute. Search keeps working meanwhile.`);
        await sleep(60_000, undefined, { signal: stopping.signal }).catch(() => {});
      }
    }
  })();
}

let starting = Promise.resolve();
let moving = Promise.resolve();
try {
  const config = readConfig();
  const state = { ready: false, token: null, extraction: () => ({ state: config.extraction.problem ? "failing" : "off", note: config.extraction.problem }) };
  for (const signal of ["SIGTERM", "SIGINT"]) process.on(signal, () => stop(0, signal));
  server = createGateway({ apiKey: config.apiKey, state, publicDomain: config.publicDomain, publicUrl: config.publicUrl, allowedOrigins: config.allowedOrigins });
  if (!config.publicUrl) log(OFF_MESSAGE);
  server.once("error", (error) => stop(1, `the gateway failed: ${error.message}`));
  server.listen(config.port, () => log(`Listening on port ${config.port}`));
  starting = start(config, state);
  starting.catch((error) => stop(1, `start failed: ${error.code ? `${error.code}: ` : ""}${error.message}`));
} catch (error) {
  if (!(error instanceof ConfigError)) throw error;
  console.error(`[memory-crystal] ${error.message}`);
  process.exitCode = 1;
}
