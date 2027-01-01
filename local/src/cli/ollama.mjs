// The CLI's checks of the local Ollama embedding provider (ILL-1634). Loopback only, through node:http (no proxy). The backend
// itself embeds every memory and query (ILL-1633); the CLI never embeds user text, it only checks the model and its digest.
import { request } from "node:http";

export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_MODEL = "nomic-embed-text";
export const NEW_INSTALL_MODEL = "embeddinggemma:300m-qat-q8_0";
export const NEW_INSTALL_DIGEST = "e84a7acc23943b7a589852cf6da122f0b925631b7884f297a001303dff54ffe6";
/** The models ILL-1633 supports (convex/crystal/localEmbeddings.ts) and their native vector length. */
const MODEL_DIMENSIONS = new Map([["nomic-embed-text", 768], ["nomic-embed-text:latest", 768], ["nomic-embed-text:v1.5", 768], ["embeddinggemma:300m-qat-q8_0", 768]]);
const PROBE_TEXT = "memorycrystal provider check";
/** An Ollama manifest digest as /api/tags reports it, and as CRYSTAL_OLLAMA_EMBEDDING_DIGEST (ILL-1651) pins it. */
export const OLLAMA_DIGEST = /^[0-9a-f]{64}$/;

export class OllamaCheckError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}
const fail = (code, message) => new OllamaCheckError(code, message);

/** `http://127.0.0.1:<port>` or `http://[::1]:<port>` with nothing else, as the backend requires; returns its normal form. */
export function parseOllamaUrl(value) {
  let url;
  try { url = new URL(value); } catch { throw fail("INVALID_OPTIONS", `Not a valid Ollama URL: ${value}`); }
  if (url.protocol !== "http:" || !["127.0.0.1", "[::1]"].includes(url.hostname) || url.username || url.password || url.search || url.hash || url.pathname !== "/") {
    throw fail("INVALID_OPTIONS", "The Ollama URL must be http://127.0.0.1:<port> or http://[::1]:<port> (loopback only, no path)");
  }
  return url.origin;
}

export function checkModelName(model) {
  if (!MODEL_DIMENSIONS.has(model)) throw fail("INVALID_OPTIONS", `Unsupported embedding model "${model}"; use one of ${[...MODEL_DIMENSIONS.keys()].join(", ")}`);
  return model;
}

function ollamaJson(baseUrl, path, body, timeoutMs) {
  const url = new URL(path, baseUrl);
  const payload = body === undefined ? undefined : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = request({
      host: url.hostname.replace(/^\[|\]$/g, ""), port: url.port, path: url.pathname, method: payload ? "POST" : "GET", agent: false,
      signal: AbortSignal.timeout(timeoutMs), headers: payload ? { "content-type": "application/json" } : {},
    }, (res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch {}
        resolve({ status: res.statusCode, body: json });
      });
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(payload);
  });
}

const sameModel = (reported, requested) => reported === requested || (!requested.includes(":") && reported === `${requested}:latest`);

/**
 * The installed model's digest from `/api/tags`, and, with `embed`, one embedding of a fixed probe text that must have the
 * model's exact length. Resolves `{ digest, dimensions }`; an unreachable server is `PROVIDER_UNAVAILABLE`, a missing model
 * `MODEL_MISSING`, anything unexpected `PROVIDER_INVALID`.
 */
export async function checkOllama(baseUrl, model, { embed = false, timeoutMs = 60_000 } = {}) {
  const ask = (path, body) => ollamaJson(baseUrl, path, body, timeoutMs).catch((error) => {
    throw fail("PROVIDER_UNAVAILABLE", `Ollama is not reachable at ${baseUrl} (${error.code ?? error.name}). Start it (ollama serve) and retry.`);
  });
  const tags = await ask("/api/tags");
  if (tags.status !== 200 || !Array.isArray(tags.body?.models)) throw fail("PROVIDER_INVALID", `${baseUrl}/api/tags answered HTTP ${tags.status}; is this Ollama?`);
  // As the backend checks a pin (ILL-1651): an entry whose name and model disagree is ambiguous, and every entry naming the
  // model must carry one valid digest, so init never pins weights the backend would then refuse.
  const entries = tags.body.models.filter((m) => {
    const identities = [m?.name, m?.model].filter((identity) => identity !== undefined);
    const matching = identities.filter((identity) => sameModel(identity, model)).length;
    if (matching > 0 && matching < identities.length) throw fail("PROVIDER_INVALID", `Ollama lists an entry for ${model} whose name and model disagree`);
    return matching > 0;
  });
  if (entries.length === 0) throw fail("MODEL_MISSING", `Ollama at ${baseUrl} does not have ${model}. Run: ollama pull ${model}`);
  const digests = new Set(entries.map((m) => m.digest));
  const [digest] = digests;
  if (digests.size !== 1 || typeof digest !== "string" || !OLLAMA_DIGEST.test(digest)) {
    throw fail("PROVIDER_INVALID", `Ollama reported no single valid digest for ${model}`);
  }
  const result = { digest, dimensions: null };
  if (!embed) return result;
  const answer = await ask("/api/embed", { model, input: [PROBE_TEXT] });
  const vector = answer.body?.embeddings?.[0];
  if (answer.status !== 200 || !sameModel(answer.body?.model, model) || !Array.isArray(vector) || vector.length !== MODEL_DIMENSIONS.get(model)) {
    throw fail("PROVIDER_INVALID", `Ollama did not return a ${MODEL_DIMENSIONS.get(model)}-value ${model} embedding (HTTP ${answer.status})`);
  }
  return { ...result, dimensions: vector.length };
}

export async function pullModel(baseUrl, model, { timeoutMs = 30 * 60_000 } = {}) {
  const answer = await ollamaJson(baseUrl, "/api/pull", { model, stream: false }, timeoutMs).catch((error) => {
    throw fail("PROVIDER_UNAVAILABLE", `Ollama at ${baseUrl} could not download ${model} (${error.code ?? error.name}). Run: ollama pull ${model}`);
  });
  if (answer.status !== 200 || answer.body?.status !== "success") {
    throw fail("MODEL_MISSING", `Ollama could not download ${model} (HTTP ${answer.status}${answer.body?.error ? `: ${answer.body.error}` : ""}). Run: ollama pull ${model}`);
  }
}

export function assertNewInstallDigest(model, digest) {
  if (model === NEW_INSTALL_MODEL && digest !== NEW_INSTALL_DIGEST) {
    throw fail("PROVIDER_CHANGED",
      `Ollama serves ${model} with digest ${digest.slice(0, 12)}, not ${NEW_INSTALL_DIGEST.slice(0, 12)} as pinned for new installs. ` +
      `Run: ollama rm ${model} && ollama pull ${model}`);
  }
}

/**
 * Refuses Ollama weights other than the pinned ones before a command starts the backend: the index would mix vectors of two
 * models. The backend enforces the same pin around every embedding request (ILL-1651), so a change while it runs is refused too.
 */
export function assertPinnedDigest(model, pinned, digest) {
  if (digest !== pinned) {
    throw fail("PROVIDER_CHANGED",
      `This install's memory index is pinned to ${model} digest ${pinned.slice(0, 12)}; Ollama now serves digest ${digest.slice(0, 12)}. ` +
      "Restore that model, or use a new home; a populated index is never switched.");
  }
}
