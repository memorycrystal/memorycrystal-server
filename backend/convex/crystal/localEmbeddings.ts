/**
 * ILL-1633: embedding profile for the account-free local backend.
 *
 * Hosted and existing Docker deployments leave CRYSTAL_EMBEDDING_PROFILE unset
 * and keep the OpenRouter user-key path unchanged. A local deployment
 * (CRYSTAL_BACKEND=local) opts in explicitly:
 *
 * - "local-ollama": a loopback Ollama server embeds every write and query.
 *   No cloud call is made, even when Ollama fails or an OpenRouter key exists.
 * - "local-openrouter": the existing personal OpenRouter key path, opted in
 *   explicitly; the vectors carry the hosted model identity.
 *
 * Each profile names one vector model identity, and vectors are stamped with
 * it. A profile only works after the deployment's memory index is claimed for
 * that identity (the localEmbeddingIndex singleton), and the claim is only
 * granted while the memory tables are empty. Once claimed, the configured
 * profile must name the claimed identity, and every write to the vector table
 * (in the write helpers, inside the writing transaction), every embedding
 * request (before the cache) and every caller-supplied query vector is held
 * to it. So every vector in a claimed index has the claimed identity, whatever
 * profile changes, replacements or migrations happen later, and existing data
 * is never adopted.
 *
 * ILL-1651: a deployment can also pin the Ollama model to its manifest digest
 * (CRYSTAL_OLLAMA_EMBEDDING_DIGEST, as /api/tags reports it). A same-name
 * model can be replaced at any time, so every request is bracketed by two
 * /api/tags checks within its deadline, and its answer is used only when both
 * prove the pinned model. The pin does not change the vector identity.
 *
 * ILL-1658: nomic-embed-text is a retrieval model trained with task prefixes,
 * so a memory is embedded as "search_document: <text>" and a recall query as
 * "search_query: <text>". Prefixed and unprefixed vectors are not comparable,
 * so the prefixed vectors have their own identity (".../search-prefix-v1"): an
 * index claimed before the prefixes were added is refused with
 * embedding_index_mismatch, never mixed. The hosted path sends no prefix.
 *
 * embeddinggemma is the second supported model. Its document prefix has a
 * title slot, so a memory is embedded as "title: <title> | text: <text>".
 * Every model carries its own recall tuning (localRecallTuning), because each
 * one spreads its cosine scores differently. Hosted ranking never reads it.
 *
 * This module imports no other repository module, so embeddings.ts,
 * memoryVectors.ts and memoryEmbeddingRefs.ts can use it without a cycle.
 */
import { ConvexError } from "convex/values";

export const LOCAL_OLLAMA_PROFILE = "local-ollama";
export const LOCAL_OPENROUTER_PROFILE = "local-openrouter";
export const DEFAULT_OLLAMA_URL = "http://127.0.0.1:11434";
export const DEFAULT_OLLAMA_EMBEDDING_MODEL = "nomic-embed-text";
/**
 * Covers a cold model load on a modest machine; a timeout is a retryable provider error. With a pinned digest it also
 * covers both digest checks: one deadline for the whole exchange.
 */
export const OLLAMA_EMBED_TIMEOUT_MS = 30_000;
/** An Ollama manifest digest as /api/tags reports it: a bare lowercase sha256, no "sha256:" prefix. */
const OLLAMA_DIGEST = /^[0-9a-f]{64}$/;

/** What a text is embedded for: a stored memory or a recall query. */
export type EmbeddingPurpose = "document" | "query";
type TaskPrefixes = Readonly<Record<EmbeddingPurpose, string>>;
/** A linear map from a model's cosine scores to the scale the hosted ranking thresholds were set on. */
export type VectorScoreScale = Readonly<{ fromLow: number; fromHigh: number; toLow: number; toHigh: number }>;
/**
 * How recall reads one local model's scores. Every field is optional and an absent one keeps the hosted rule, so a
 * profile without tuning (and every hosted deployment) ranks exactly as before.
 */
export type LocalRecallTuning = Readonly<{
  /** rankRecallV2Candidates drops a candidate without strong lexical support this far below the best vector score. */
  vectorGapLimit?: number;
  /** The least (scaled) vector score of a candidate without lexical support; the hosted floor when absent. */
  vectorFloor?: number;
  /**
   * When nothing passes the floor, the best candidate that shares a word with the query and is at or above this
   * (scaled) vector score is kept.
   */
  nearMissFloor?: number;
  /** Applied to every vector score before ranking. */
  vectorScale?: VectorScoreScale;
  /** Applied to knowledge base query scores, whose scorer has its own relevance floor. */
  knowledgeBaseVectorScale?: VectorScoreScale;
  vectorWeight?: number;
  lexicalWeight?: number;
  /** Text match a candidate needs, instead of a vector score over the floor, to be kept. */
  lexicalSupportMinimum?: number;
  /**
   * The least relevance of a memory that holds every informative word of the query. The model reads only the first part
   * of a long memory, so a name further down is found by its words alone.
   */
  allTermsRelevance?: number;
  /** "18400" and "18,400" are the same number: text search looks for both, and word matching reads them as one. */
  joinThousands?: true;
  /** An update that ranks at most this far below the memory it updates is placed above it. */
  updateGapLimit?: number;
  /**
   * Of two memories that say the same thing except that one negates it ("may borrow", "may not borrow"), the one that
   * matches the question's polarity is placed directly above the other when it ranks at most updateGapLimit below it.
   */
  matchQueryPolarity?: true;
  /** A top result at or above this (scaled) vector score is "strong" even when it shares no words with the query. */
  strongVectorAlone?: number;
  askedRoleVectorBar?: number;
  /** The most memories an unfiltered recall returns when no result is strong: `few`, or `some` when the best one scores `someFrom`. */
  weakResultLimit?: { few: number; some: number; someFrom: number };
  askedNames?: true;
  /** The coverage diagnostics name the question words that no returned memory holds. */
  missingTerms?: true;
  /** A short memory of several sentences also gets a vector for each of them (memoryParts.ts). */
  sentenceParts?: true;
  /** While a move to another model runs (localModelMove.ts), a memory without a vector of it ranks by its words alone. */
  wordsWithoutVector?: true;
}>;
/**
 * The task prefixes nomic-embed-text was trained with (its model card requires them). Measured with the same weights
 * (ILL-1658), they lifted the 2 of 7 paraphrase fixtures that raw text left under the recall vector floor, and each
 * query kept the same top match.
 */
const NOMIC_TASK_PREFIXES: TaskPrefixes = { document: "search_document: ", query: "search_query: " };
/**
 * Recall drops a candidate without strong lexical support whose vector score is more than this below the best one
 * (rankRecallV2Candidates vectorGapLimit). Prefixed nomic scores sit closer together than the hosted model's, so a
 * near-topic memory can pass the hosted floor; measured (ILL-1658), every target was the best vector hit, and this gap
 * removed the 7 fixtures' 3 wrong matches and 24 of 28 on a 32-pair set.
 */
const NOMIC_RECALL_TUNING: LocalRecallTuning = { vectorGapLimit: 0.05 };

/** The retrieval prefixes from the embeddinggemma model card. ollamaEmbeddingInput fills in the title. */
const GEMMA_TASK_PREFIXES: TaskPrefixes = { document: "title: none | text: ", query: "task: search result | query: " };
/**
 * embeddinggemma's cosine scores are wide apart and low: on two 80-memory sets the right memory usually scored 0.35 to
 * 0.75, unrelated ones under 0.25 and near-topic ones up to 0.53. The scale moves that range onto the hosted floor.
 * The vector signal then separates memories better than shared words do, so words count for less, and a single shared
 * common word no longer keeps a candidate. Chosen on one set and confirmed on another that was not used for tuning
 * (first result right: 0.92, against 0.72 for nomic-embed-text under the previous rules). The floor and the gap are the
 * tightest pair that kept every right answer on the tuning set; they removed a quarter of the unrelated results.
 */
const GEMMA_RECALL_TUNING: LocalRecallTuning = {
  vectorScale: { fromLow: 0.25, fromHigh: 0.75, toLow: 0.60, toHigh: 0.95 },
  knowledgeBaseVectorScale: { fromLow: 0.20, fromHigh: 0.75, toLow: 0.35, toHigh: 0.95 },
  vectorFloor: 0.61,
  nearMissFloor: 0.59,
  vectorGapLimit: 0.17,
  vectorWeight: 0.90,
  lexicalWeight: 0.10,
  lexicalSupportMinimum: 0.39,
  strongVectorAlone: 0.81,
  allTermsRelevance: 0.45,
  joinThousands: true,
  updateGapLimit: 0.25,
  matchQueryPolarity: true,
  askedRoleVectorBar: 0.86,
  weakResultLimit: { few: 3, some: 5, someFrom: 0.5 },
  askedNames: true,
  missingTerms: true,
  sentenceParts: true,
};

/** The active local model's recall tuning, or undefined (hosted and every other profile: the hosted rules). */
export function localRecallTuning(): LocalRecallTuning | undefined {
  try {
    const profile = resolveLocalEmbeddingProfile();
    const tuning = profile?.kind === "ollama" ? OLLAMA_EMBEDDING_MODELS.get(profile.model)?.recallTuning : undefined;
    return tuning && process.env.CRYSTAL_LOCAL_MODEL_MOVE === "on" ? { ...tuning, wordsWithoutVector: true } : tuning;
  } catch {
    return undefined;
  }
}

/** "1,250,000" as "1250000". A comma between other digit groups stays. */
export function joinThousands(text: string): string {
  return text.replace(/(?<![\d,])\d{1,3}(?:,\d{3})+(?![\d,]*\d)/g, (number) => number.replaceAll(",", ""));
}

/**
 * The query for a text index with the other spelling of each number in front. The index splits "18,400" into two words,
 * so it does not know it as "18400". It reads 16 words and completes the last one, so a long query stays as it is.
 */
export function withBothNumberForms(query: string): string {
  if (!localRecallTuning()?.joinThousands || !/\d{4}|\d,\d{3}/.test(query) || query.trim().split(/\s+/).length > 10) return query;
  const other = [...query.matchAll(/(?<![\d.,])(?:\d{4,12}|\d{1,3}(?:,\d{3})+)(?![\d,]*\d)/g)].slice(0, 2).map(([number]) =>
    number.includes(",") ? joinThousands(number) : number.replace(/\B(?=(?:\d{3})+$)/g, ","));
  return other.length ? `${other.join(" ")} ${query}` : query;
}

/** A vector score on the scale's target range, within 0 to 1. Zero means "no vector score" and stays zero. */
export function scaleVectorScore(score: number, scale: VectorScoreScale | undefined): number {
  if (!scale || !(score > 0)) return score;
  const slope = (scale.toHigh - scale.toLow) / (scale.fromHigh - scale.fromLow);
  return Math.max(0, Math.min(1, scale.toLow + (score - scale.fromLow) * slope));
}

/** Ends the identity of a model embedded with task prefixes: its vectors are not comparable with unprefixed ones. */
const TASK_PREFIX_IDENTITY = "search-prefix-v1";

/**
 * Supported Ollama models, their exact native vector length and their task
 * prefixes. A model is listed only when its vectors fit the 3,072-dimensional
 * index by exact zero extension. Any other model or length is refused, never
 * padded or truncated. Tags are listed explicitly because each tag can name
 * different weights.
 */
type OllamaModelSpec = {
  nativeDimensions: number;
  taskPrefixes?: TaskPrefixes;
  /** The document prefix has a title slot, so a memory's title is embedded with its text. */
  titledDocuments?: true;
  recallTuning?: LocalRecallTuning;
};
const NOMIC: OllamaModelSpec = { nativeDimensions: 768, taskPrefixes: NOMIC_TASK_PREFIXES, recallTuning: NOMIC_RECALL_TUNING };
const GEMMA: OllamaModelSpec = {
  nativeDimensions: 768, taskPrefixes: GEMMA_TASK_PREFIXES, titledDocuments: true, recallTuning: GEMMA_RECALL_TUNING,
};
const OLLAMA_EMBEDDING_MODELS: ReadonlyMap<string, OllamaModelSpec> = new Map([
  ["nomic-embed-text", NOMIC],
  ["nomic-embed-text:latest", NOMIC],
  ["nomic-embed-text:v1.5", NOMIC],
  ["embeddinggemma:300m-qat-q8_0", GEMMA],
]);
/** The vector identity of the explicit OpenRouter opt-in: the hosted model (memoryVectors.MEMORY_VECTOR_MODEL). */
export const OPENROUTER_VECTOR_MODEL = "google/gemini-embedding-2-preview";

/** Literal loopback addresses only: a host name could resolve elsewhere. */
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "[::1]"]);

export type LocalOllamaProfile = {
  kind: "ollama";
  baseUrl: string;
  model: string;
  nativeDimensions: number;
  /** Stored as crystalMemoryEmbeddings.model; ties the index to this model and its task prefixes. */
  vectorModel: string;
  /** Set when the model embeds documents and queries with different prefixes. */
  taskPrefixes?: TaskPrefixes;
  /** Set when a document is embedded with its title. */
  titledDocuments?: true;
  /** Set only when pinned: the manifest digest /api/tags must report for `model` before and after every request. */
  digest?: string;
};
export type LocalOpenRouterProfile = { kind: "openrouter" };
export type LocalEmbeddingProfile = LocalOllamaProfile | LocalOpenRouterProfile;

type ProfileEnv = Record<string, string | undefined>;

function configError(message: string): Error {
  return new Error(`Invalid local embedding configuration: ${message}`);
}

/** Refuses a vector or query whose model differs from the identity the index is claimed for. */
export function embeddingIndexMismatch(claimed: string, requested: string) {
  return new ConvexError({
    code: "embedding_index_mismatch",
    claimed,
    requested,
    message: `This deployment's memory index is claimed for ${claimed}; refusing ${requested}. ` +
      "Switching providers needs a fresh local index; in-place re-embedding is not supported.",
  });
}

/** Refuses everything on a claimed index while no profile is configured: the claim names one. */
export function embeddingProfileRequired(claimed: string, requested: string) {
  return new ConvexError({
    code: "embedding_profile_required",
    claimed,
    requested,
    message: `This deployment's memory index is claimed for ${claimed}; set CRYSTAL_EMBEDDING_PROFILE to the profile that produces it.`,
  });
}

/** Refuses a profile on an index that was never claimed, so existing vectors are never adopted. */
export function embeddingIndexUnclaimed(requested: string) {
  return new ConvexError({
    code: "embedding_index_unclaimed",
    requested,
    message: "CRYSTAL_EMBEDDING_PROFILE is set but the memory index is not claimed. " +
      "Claim it once on an empty deployment with crystal/memoryVectors:claimLocalEmbeddingIndex.",
  });
}

type ClaimDb = { query: (table: "localEmbeddingIndex") => any };

/** The identity this deployment's memory index is claimed for, or null. One indexed point read. */
export async function readLocalIndexClaim(db: ClaimDb): Promise<string | null> {
  const row = await db.query("localEmbeddingIndex")
    .withIndex("by_marker", (q: any) => q.eq("marker", "singleton"))
    .unique();
  if (!row) return null;
  if (typeof row.identity !== "string" || !row.identity) throw new Error("Local embedding index claim is malformed");
  return row.identity;
}

/** The vector identity a profile writes and queries with. */
export function profileVectorModel(profile: LocalEmbeddingProfile): string {
  return profile.kind === "ollama" ? profile.vectorModel : OPENROUTER_VECTOR_MODEL;
}

/**
 * Throws unless a vector of `model` may enter, or a query vector of `model` may
 * search, this deployment's memory index. Hosted deployments (no
 * CRYSTAL_BACKEND=local) return without a read. A claimed local deployment
 * accepts only the claimed model, and only while the configured profile names
 * that model. A local deployment with a profile and no claim accepts nothing.
 * A local deployment with neither keeps the existing Docker behaviour.
 */
export async function assertLocalIndexIdentity(db: ClaimDb, model: string): Promise<void> {
  if (process.env.CRYSTAL_BACKEND !== "local") return;
  const profile = resolveLocalEmbeddingProfile();
  const claimed = await readLocalIndexClaim(db);
  if (claimed === null) {
    if (profile) throw embeddingIndexUnclaimed(model);
    return;
  }
  if (!profile) throw embeddingProfileRequired(claimed, model);
  const active = profileVectorModel(profile);
  if (active !== claimed) throw embeddingIndexMismatch(claimed, active);
  if (model !== claimed) throw embeddingIndexMismatch(claimed, model);
}

/**
 * Whether a vector the caller computed may be written or searched as is. Only
 * hosted deployments and legacy local ones (no profile and no claim) accept
 * one; a profile or a claim means the server embeds the text itself.
 */
export async function localIndexAcceptsCallerVectors(db: ClaimDb): Promise<boolean> {
  if (process.env.CRYSTAL_BACKEND !== "local") return true;
  try {
    if (resolveLocalEmbeddingProfile()) return false;
  } catch {
    return false;
  }
  return (await readLocalIndexClaim(db)) === null;
}

/** The vector model identity an Ollama model's zero-extended vectors are stored under. */
export function ollamaVectorModel(model: string, nativeDimensions: number, taskPrefixed: boolean): string {
  return `ollama/${model}/${nativeDimensions}-zero-extended${taskPrefixed ? `/${TASK_PREFIX_IDENTITY}` : ""}`;
}

/** Longest title placed in a document prefix. */
const MAX_EMBEDDED_TITLE_CHARS = 200;

/** The title as a model with titled documents embeds it, or "" (another model, a query, or no title). */
export function embeddedTitle(profile: LocalOllamaProfile, purpose: EmbeddingPurpose, title: string | null | undefined): string {
  if (!profile.titledDocuments || purpose !== "document") return "";
  // The prefix separates its fields with "|", so one inside the title is replaced.
  return (title ?? "").replace(/[\s|]+/g, " ").trim().slice(0, MAX_EMBEDDED_TITLE_CHARS).trim();
}

const MAX_QUERY_CHARS = 2_000;

/** The exact text sent to Ollama for one input: the model's task prefix for the purpose, then the text. */
export function ollamaEmbeddingInput(
  profile: LocalOllamaProfile,
  purpose: EmbeddingPurpose,
  text: string,
  title?: string | null,
): string {
  // Embedding time grows with the text, and a question's subject is in its first lines.
  if (purpose === "query" && text.length > MAX_QUERY_CHARS) text = text.slice(0, MAX_QUERY_CHARS).replace(/[\ud800-\udbff]$/, "");
  const documentTitle = embeddedTitle(profile, purpose, title);
  if (documentTitle) return `title: ${documentTitle} | text: ${text}`;
  return (profile.taskPrefixes?.[purpose] ?? "") + text;
}

function parseOllamaUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw configError("CRYSTAL_OLLAMA_URL is not a valid URL");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw configError("CRYSTAL_OLLAMA_URL must use http or https");
  }
  if (!LOOPBACK_HOSTS.has(url.hostname)) {
    throw configError("CRYSTAL_OLLAMA_URL must use a loopback address (127.0.0.1 or [::1])");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw configError("CRYSTAL_OLLAMA_URL must not include credentials, a query or a fragment");
  }
  return url.origin + url.pathname.replace(/\/+$/, "");
}

/**
 * Null when no profile is set: the deployment keeps the hosted default path.
 * Throws on any invalid setting, so a typo fails loudly instead of falling
 * back to a cloud provider.
 */
export function resolveLocalEmbeddingProfile(env: ProfileEnv = process.env): LocalEmbeddingProfile | null {
  const profile = env.CRYSTAL_EMBEDDING_PROFILE?.trim();
  // Only an absent variable means unpinned. Any supplied value, even empty or blank, is a pin and must be valid
  // as given (never trimmed), so a malformed pin can never silently turn pinning off.
  const digest = env.CRYSTAL_OLLAMA_EMBEDDING_DIGEST;
  // A pin is never silently ignored: it is only valid with the profile that enforces it.
  if (digest !== undefined && profile !== LOCAL_OLLAMA_PROFILE) {
    throw configError(`CRYSTAL_OLLAMA_EMBEDDING_DIGEST is only valid with CRYSTAL_EMBEDDING_PROFILE=${LOCAL_OLLAMA_PROFILE}`);
  }
  if (!profile) return null;
  if (env.CRYSTAL_BACKEND !== "local") {
    throw configError("CRYSTAL_EMBEDDING_PROFILE is only valid when CRYSTAL_BACKEND=local");
  }
  if (profile === LOCAL_OPENROUTER_PROFILE) return { kind: "openrouter" };
  if (profile !== LOCAL_OLLAMA_PROFILE) {
    throw configError(
      `unknown CRYSTAL_EMBEDDING_PROFILE "${profile}"; use "${LOCAL_OLLAMA_PROFILE}" or "${LOCAL_OPENROUTER_PROFILE}"`,
    );
  }
  const model = env.CRYSTAL_OLLAMA_EMBEDDING_MODEL?.trim() || DEFAULT_OLLAMA_EMBEDDING_MODEL;
  const spec = OLLAMA_EMBEDDING_MODELS.get(model);
  if (!spec) {
    throw configError(
      `Ollama model "${model}" is not supported; use one of ${[...OLLAMA_EMBEDDING_MODELS.keys()].join(", ")}`,
    );
  }
  if (digest !== undefined && !OLLAMA_DIGEST.test(digest)) {
    throw configError("CRYSTAL_OLLAMA_EMBEDDING_DIGEST must be 64 lowercase hex characters, without a \"sha256:\" prefix");
  }
  return {
    kind: "ollama",
    baseUrl: parseOllamaUrl(env.CRYSTAL_OLLAMA_URL?.trim() || DEFAULT_OLLAMA_URL),
    model,
    nativeDimensions: spec.nativeDimensions,
    vectorModel: ollamaVectorModel(model, spec.nativeDimensions, spec.taskPrefixes !== undefined),
    ...(spec.taskPrefixes ? { taskPrefixes: spec.taskPrefixes } : {}),
    ...(spec.titledDocuments ? { titledDocuments: spec.titledDocuments } : {}),
    ...(digest !== undefined ? { digest } : {}),
  };
}

/** The identity of the vectors this function's Ollama model makes, so a write can refuse one the index has moved away from. */
export function producedVectorModel(): string | undefined {
  const profile = resolveLocalEmbeddingProfile();
  return profile?.kind === "ollama" ? profile.vectorModel : undefined;
}

/**
 * Places a native vector in the first dimensions of the index and fills the
 * rest with zeros. Dot products and norms are unchanged, so cosine similarity
 * between two extended vectors equals that of the native vectors exactly.
 * The length must match the model exactly, every value must be finite and the
 * vector must not be all zeros.
 */
export function zeroExtendVector(vector: unknown, nativeDimensions: number, targetDimensions: number): number[] {
  if (!Array.isArray(vector) || vector.length !== nativeDimensions) {
    const got = Array.isArray(vector) ? vector.length : typeof vector;
    throw new Error(`Ollama embedding dimension mismatch: got ${got}, expected ${nativeDimensions}`);
  }
  if (nativeDimensions > targetDimensions) {
    throw new Error(`Ollama embedding has ${nativeDimensions} dimensions; the index holds ${targetDimensions}`);
  }
  let nonZero = false;
  for (const value of vector) {
    if (typeof value !== "number" || !Number.isFinite(value)) {
      throw new Error("Ollama embedding contains a non-finite value");
    }
    if (value !== 0) nonZero = true;
  }
  if (!nonZero) throw new Error("Ollama embedding is all zeros");
  const extended = new Array<number>(targetDimensions).fill(0);
  for (let index = 0; index < nativeDimensions; index += 1) extended[index] = vector[index] as number;
  return extended;
}

export type OllamaEmbeddingResponse =
  | { ok: true; embeddings: number[][] }
  | { ok: false; status?: number };

/** Ollama names an untagged model with its ":latest" tag; any other answer, or none, is another model. */
function sameOllamaModel(reported: unknown, requested: string): boolean {
  if (typeof reported !== "string") return false;
  return reported === requested || (!requested.includes(":") && reported === `${requested}:latest`);
}

type OllamaAnswer = { ok: true; payload: any } | { ok: false; status?: number };

/** One JSON exchange with Ollama. Unreachable, refused redirects, timeouts, non-2xx and unparsable answers are failures. */
async function ollamaJson(url: string, init: RequestInit, signal: AbortSignal): Promise<OllamaAnswer> {
  try {
    // A redirect could send local text to another host, or vouch for another server's model: treat it as a failure.
    const response = await fetch(url, { ...init, redirect: "error", signal });
    if (!response.ok) return { ok: false, status: response.status };
    return { ok: true, payload: await response.json() };
  } catch {
    return { ok: false };
  }
}

const shortDigest = (digest: string) => digest.slice(0, 12);

export async function checkOllamaModelInstalled(
  env: ProfileEnv = process.env,
  timeoutMs = 1000,
): Promise<{ ok: true } | { ok: false; reason: string } | null> {
  let profile: LocalEmbeddingProfile | null;
  try {
    profile = resolveLocalEmbeddingProfile(env);
  } catch {
    return { ok: false, reason: "The local embedding settings (CRYSTAL_EMBEDDING_PROFILE and CRYSTAL_OLLAMA_*) are invalid." };
  }
  if (profile?.kind !== "ollama") return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const answer = await ollamaJson(`${profile.baseUrl}/api/tags`, { method: "GET" }, controller.signal);
    if (!answer.ok) {
      return { ok: false, reason: answer.status ? `Ollama answered ${answer.status} when asked which models it has.` : controller.signal.aborted ? "Ollama did not answer within 1 second." : "Ollama could not be reached at the configured address." };
    }
    const models: any[] = Array.isArray(answer.payload?.models) ? answer.payload.models : [];
    const entries = models.filter((entry) => [entry?.name, entry?.model].some((identity) => sameOllamaModel(identity, profile.model)));
    if (entries.length === 0) return { ok: false, reason: `The embedding model ${profile.model} is not installed in Ollama.` };
    if (profile.digest !== undefined) {
      try {
        assertPinnedDigest({ ...profile, digest: profile.digest }, answer.payload, "before");
      } catch {
        return { ok: false, reason: `Ollama does not list ${profile.model} as the version that CRYSTAL_OLLAMA_EMBEDDING_DIGEST pins.` };
      }
    }
    return { ok: true };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Throws unless an /api/tags answer lists the profile's model and every entry naming it carries the pinned digest.
 * Entries are matched by canonical name, so an untagged model is its ":latest" tag and never another tag. An entry
 * may give its identity as `name`, `model` or both; when both are present they must both name the model, so an
 * entry whose fields disagree is ambiguous and throws instead of vouching for the model.
 */
function assertPinnedDigest(profile: LocalOllamaProfile & { digest: string }, payload: any, when: "before" | "after"): void {
  const models = payload?.models;
  if (!Array.isArray(models)) throw new Error(`Ollama answered /api/tags ${when} the request without a model list`);
  const entries = models.filter((entry: any) => {
    const identities = [entry?.name, entry?.model].filter((identity) => identity !== undefined);
    const matching = identities.filter((identity) => sameOllamaModel(identity, profile.model)).length;
    if (matching > 0 && matching < identities.length) {
      throw new Error(`Ollama lists an entry for "${profile.model}" ${when} the request whose name and model disagree`);
    }
    return matching > 0;
  });
  if (entries.length === 0) {
    throw new Error(`Ollama does not list model "${profile.model}" ${when} the request; it cannot be verified`);
  }
  for (const entry of entries) {
    if (typeof entry.digest !== "string" || !OLLAMA_DIGEST.test(entry.digest)) {
      throw new Error(`Ollama reported a malformed digest for "${profile.model}" ${when} the request`);
    }
    if (entry.digest !== profile.digest) {
      throw new Error(`Ollama model "${profile.model}" has digest ${shortDigest(entry.digest)} ${when} the request; ` +
        `CRYSTAL_OLLAMA_EMBEDDING_DIGEST ${shortDigest(profile.digest)} is required`);
    }
  }
}

/** Reads /api/tags and checks the pin; a failure to read is returned (retryable), a wrong or unprovable model throws. */
async function verifyPinnedDigest(
  profile: LocalOllamaProfile & { digest: string },
  when: "before" | "after",
  signal: AbortSignal,
): Promise<OllamaAnswer> {
  const answer = await ollamaJson(`${profile.baseUrl}/api/tags`, { method: "GET" }, signal);
  if (answer.ok) assertPinnedDigest(profile, answer.payload, when);
  return answer;
}

/** Runs one Ollama exchange under OLLAMA_EMBED_TIMEOUT_MS, ending early when the caller aborts. */
async function withOllamaDeadline<T>(signal: AbortSignal | undefined, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), OLLAMA_EMBED_TIMEOUT_MS);
  const onAbort = () => controller.abort();
  signal?.addEventListener("abort", onAbort, { once: true });
  if (signal?.aborted) controller.abort();
  try {
    return await run(controller.signal);
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", onAbort);
  }
}

/**
 * ILL-1658: proves the pinned model before a cached vector is served, so weights replaced under the same tag are
 * refused for a cached query too. Unpinned profiles pass without a request. A failure to read /api/tags is returned
 * (the caller embeds afresh, which fails the same way); a wrong or unprovable model throws.
 */
export async function verifyOllamaPin(
  profile: LocalOllamaProfile,
  signal?: AbortSignal,
): Promise<{ ok: true } | { ok: false; status?: number }> {
  if (profile.digest === undefined) return { ok: true };
  const pinned = { ...profile, digest: profile.digest };
  const answer = await withOllamaDeadline(signal, (deadline) => verifyPinnedDigest(pinned, "before", deadline));
  return answer.ok ? { ok: true } : answer;
}

/**
 * One request to Ollama's /api/embed. Unreachable servers, timeouts and
 * non-2xx answers return a provider failure (with the status when there is
 * one), which callers retry like any provider error. An answer from another
 * model, a different number of vectors or a vector of the wrong shape throws:
 * nothing is written from an incompatible answer. Each input is sent with the
 * model's task prefix for `purpose`; `titles` (one per input) are used only by
 * a model with titled documents.
 *
 * With a pinned digest, /api/tags is read right before the text is sent and
 * right after the answer is read, under the same deadline. The text is not
 * sent unless the first check proves the pinned model, and the answer is
 * discarded unless the second one does too. A replacement that is undone
 * again between the two checks is not detectable through Ollama's API.
 */
export async function requestOllamaEmbeddings(
  profile: LocalOllamaProfile,
  purpose: EmbeddingPurpose,
  inputs: string[],
  targetDimensions: number,
  signal?: AbortSignal,
  titles?: ReadonlyArray<string | null | undefined>,
): Promise<OllamaEmbeddingResponse> {
  const pinned = profile.digest !== undefined ? { ...profile, digest: profile.digest } : null;
  const answer = await withOllamaDeadline(signal, async (deadline): Promise<OllamaAnswer> => {
    if (pinned) {
      const before = await verifyPinnedDigest(pinned, "before", deadline);
      if (!before.ok) return before;
    }
    const embedded = await ollamaJson(`${profile.baseUrl}/api/embed`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ model: profile.model, input: inputs.map((text, index) => ollamaEmbeddingInput(profile, purpose, text, titles?.[index])) }),
    }, deadline);
    if (!embedded.ok || !pinned) return embedded;
    const after = await verifyPinnedDigest(pinned, "after", deadline);
    return after.ok ? embedded : after;
  });
  if (!answer.ok) return answer;
  const payload = answer.payload;
  if (!sameOllamaModel(payload?.model, profile.model)) {
    throw new Error(`Ollama answered with model "${String(payload?.model)}", expected "${profile.model}"`);
  }
  const embeddings = payload?.embeddings;
  if (!Array.isArray(embeddings) || embeddings.length !== inputs.length) {
    throw new Error(
      `Ollama returned ${Array.isArray(embeddings) ? embeddings.length : "no"} embeddings for ${inputs.length} inputs`,
    );
  }
  return {
    ok: true,
    embeddings: embeddings.map((vector: unknown) => zeroExtendVector(vector, profile.nativeDimensions, targetDimensions)),
  };
}
