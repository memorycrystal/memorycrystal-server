// Moves a running server's memories to another search model, when the owner asks for it with MEMORY_CRYSTAL_SEARCH_MODEL.
// The backend steps are crystal/localModelMove's, which the local install's own switch can call too.
import { setTimeout as sleep } from "node:timers/promises";

/** The models the image ships, by the names an owner may set. */
export const SEARCH_MODELS = Object.freeze({ embeddinggemma: "embeddinggemma:300m-qat-q8_0", "nomic-embed-text": "nomic-embed-text" });
export const MOVE_JOURNAL = "model-move.json";
export const vectorIdentity = (model) => `ollama/${model}/768-zero-extended/search-prefix-v1`;

/** The model the owner asked for, or null when MEMORY_CRYSTAL_SEARCH_MODEL is unset. */
export function requestedSearchModel(env = process.env) {
  const value = env.MEMORY_CRYSTAL_SEARCH_MODEL?.trim().toLowerCase();
  if (!value) return null;
  const model = SEARCH_MODELS[value] ?? Object.values(SEARCH_MODELS).find((name) => name === value);
  if (!model) throw new Error(`MEMORY_CRYSTAL_SEARCH_MODEL must be ${Object.keys(SEARCH_MODELS).join(" or ")}.`);
  return model;
}

/**
 * The model to move to: the one the owner asks for, else the one an unfinished move was going to. Null when there is nothing
 * to do. Without the setting nothing moves, except a move the owner started and a restart interrupted.
 */
export function moveTarget({ requested, current, journal }) {
  const target = requested ?? (journal?.phase === "running" ? journal.to.model : null);
  return target && (target !== current || journal?.phase === "running") ? target : null;
}

/** The side of an unfinished move that the index is claimed for, when the database refused the model this server recorded. */
export function claimedSide(journal, error) {
  if (journal?.phase !== "running" || error.code !== "EMBEDDING_INDEX_FAILED") return null;
  return [journal.from, journal.to].find((side) => error.message.includes(`is claimed for ${vectorIdentity(side.model)};`)) ?? null;
}

/**
 * Runs a move to `to` ({ model, digest }) on the running database and resolves when every memory has a vector of it.
 * Safe to run again after any interruption. `call` runs a backend function, `setEnv` sets deployment variables, and
 * `saveModel` records the model in the server's own settings so that the next start uses it.
 */
export async function moveSearchModel({ from, to, call: callOnce, setEnv, saveModel, writeJournal, log, signal }) {
  const identity = vectorIdentity(to.model);
  // The database takes a few MiB of writes a second and refuses the rest; vectors are large.
  const call = async (path, args) => {
    for (;;) {
      try { return await callOnce(path, args); } catch (error) {
        if (!/TooManyWrites/.test(error.message)) throw error;
        await sleep(1_000, undefined, { signal });
      }
    }
  };
  await writeJournal({ format: 1, phase: "running", from, to, startedAt: new Date().toISOString() });
  log(`Moving the memories from ${from.model} to ${to.model}. Search keeps working: memories not read again yet are found by their words`);
  await setEnv({ CRYSTAL_LOCAL_MODEL_MOVE: "on" });
  for (let set = 0; ; ) {
    signal?.throwIfAborted();
    const { phase } = await call("crystal/localModelMove:step", { to: identity });
    if (phase === "ready") break;
    if (phase === "claimed") {
      await saveModel(to);
      await setEnv({ CRYSTAL_OLLAMA_EMBEDDING_MODEL: to.model, CRYSTAL_OLLAMA_EMBEDDING_DIGEST: to.digest });
    } else if (phase === "aside" && ++set % 20 === 0) log("Still setting the old vectors aside");
  }
  // Reading a memory again must not merge it into a similar one that already has its new vector.
  await setEnv({ MEMORY_CRYSTAL_NEAR_DEDUPE: "off" });
  let embedded = 0;
  for (let pass = 0; ; pass++) {
    for (let cursor = null; ;) {
      signal?.throwIfAborted();
      const result = await call("crystal/vectorlessSweep:sweep", { cursor, dryRun: false, maxEmbeds: 100, batchLimit: 100, maxPages: 500 });
      if (result.counts.error || result.counts.no_vector || result.counts.skipped_failures) {
        throw new Error(`the search model did not read every memory (${JSON.stringify(result.counts)})`);
      }
      embedded += result.counts.embedded ?? 0;
      if (result.done) break;
      cursor = result.nextCursor;
      log(`${embedded} memories read with ${to.model}`);
    }
    let vectorless = 0;
    for (let cursor = null; ;) {
      signal?.throwIfAborted();
      const check = await call("crystal/vectorlessSweep:sweep", { cursor, dryRun: true, batchLimit: 100, maxPages: 500 });
      vectorless += check.counts.vectorless ?? 0;
      if (check.done) break;
      cursor = check.nextCursor;
    }
    if (vectorless === 0) break;
    if (pass === 2) throw new Error(`${vectorless} memories still have no vector`);
  }
  await setEnv({ MEMORY_CRYSTAL_NEAR_DEDUPE: "on", CRYSTAL_LOCAL_MODEL_MOVE: "off" });
  // Long memories also get a vector for each part. A part job that a restart lost is queued again after five minutes.
  for (let started = Date.now(), queued = started; ; await sleep(15_000, undefined, { signal })) {
    const queue = Date.now() - queued > 300_000;
    let left = 0;
    for (let cursor = null; ;) {
      signal?.throwIfAborted();
      const page = await call("crystal/localModelMove:partsLeft", { cursor, queue });
      left += page.left;
      if (!page.nextCursor) break;
      cursor = page.nextCursor;
    }
    if (left === 0) break;
    if (queue) queued = Date.now();
    if (Date.now() - started > 1_800_000) throw new Error(`the parts of ${left} long memories were not all read within 30 minutes`);
  }
  while (!(await call("crystal/localModelMove:finish", { to: identity })).done) signal?.throwIfAborted();
  await writeJournal({ format: 1, phase: "done", from, to, finishedAt: new Date().toISOString() });
  log(`Moved to ${to.model}: ${embedded} memories read again`);
}
