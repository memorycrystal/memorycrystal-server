// Response trimming keeps hosted MCP payloads lean while preserving the
// provenance fields callers need to judge recalled memories.
import {
  applyRecallContentLimit,
  redactRecallMessageText,
  RECALL_MEMORY_CONTENT_MAX,
  RECALL_MESSAGE_CONTENT_MAX,
  RECALL_ASSET_CONTENT_MAX,
  trimRecallMessage,
  trimRecallMessages,
  channelHintOf,
} from "./contract/toolContract.js";

// Excerpts are cut by code point, like recall content, so a cut never leaves half of a surrogate pair.
function truncate(text: string | undefined, max: number): string {
  if (!text) return "";
  const cut = applyRecallContentLimit(text, max);
  return cut.truncated ? cut.content + "…" : cut.content;
}

export function redactSecrets(text: string | undefined): string {
  return redactRecallMessageText(text);
}

function filterTags(tags: unknown): string[] {
  if (!Array.isArray(tags)) return [];
  return tags.filter((tag) => typeof tag === "string" && !tag.startsWith("source:"));
}

export function trimMemory(memory: any, contentMax = RECALL_MEMORY_CONTENT_MAX) {
  const limited = applyRecallContentLimit(redactSecrets(memory.content), contentMax);
  const found = typeof memory.passage === "string" ? redactSecrets(memory.passage) : "";
  const shown = limited.content;
  const passage = !shown ? found : shown.includes(found) ? "" : found.startsWith(shown) ? found.slice(shown.length).trimStart() : found;
  return {
    _id: memory._id,
    memoryId: memory._id ?? memory.memoryId ?? memory.id,
    title: memory.title,
    content: limited.content,
    ...(limited.truncated ? { truncated: true } : {}),
    ...(passage ? { passage } : {}),
    store: memory.store,
    category: memory.category,
    tags: filterTags(memory.tags),
    score: memory.score,
    createdAt: memory.createdAt,
    ...(typeof memory.source === "string" ? { source: redactSecrets(memory.source) } : {}),
    ...(typeof memory.age === "string" ? { age: redactSecrets(memory.age) } : {}),
    ...(memory.stale === true ? { stale: true } : {}),
    ...(memory.contradicted === true ? { contradicted: true } : {}),
    ...(memory.superseded === true ? { superseded: true } : {}),
    ...(typeof memory.possiblyOutdatedBy === "string" ? { possiblyOutdatedBy: memory.possiblyOutdatedBy } : {}),
    ...(typeof memory.channel === "string" ? { channel: memory.channel } : {}),
    // ILL-245 R10: preserve relevance
    ...(typeof memory.relevance === "number" ? { relevance: memory.relevance } : {}),
  };
}

export function trimMessage(message: any, contentMax = RECALL_MESSAGE_CONTENT_MAX) {
  return trimRecallMessage(message, contentMax);
}

function trimAssetContext(asset: any, contentMax = 300) {
  return {
    id: asset.id,
    modality: asset.modality,
    kind: asset.kind,
    title: truncate(redactSecrets(asset.title), 80),
    summary: truncate(redactSecrets(asset.summary), contentMax),
    extractedText: asset.extractedText ? truncate(redactSecrets(asset.extractedText), contentMax) : undefined,
    transcript: asset.transcript ? truncate(redactSecrets(asset.transcript), contentMax) : undefined,
    tags: filterTags(asset.tags),
    channel: asset.channel,
    createdAt: asset.createdAt,
  };
}

/** How well the memories answer the query. Timings, candidate counts and the account stay in the HTTP API's response. */
function trimCoverage(coverage: any) {
  return { quality: coverage.quality, note: coverage.note, ...(Array.isArray(coverage.missingTerms) ? { missingTerms: coverage.missingTerms } : {}) };
}

export function trimRecallResponse(raw: any, contentMax = RECALL_MEMORY_CONTENT_MAX) {
  return {
    memories: (raw.memories ?? []).map((memory: any) => trimMemory(memory, contentMax)),
    messageMatches: trimRecallMessages(raw.messageMatches, RECALL_MESSAGE_CONTENT_MAX),
    // ILL-245 R7: preserve promotionCandidates
    ...(Array.isArray(raw.promotionCandidates) && raw.promotionCandidates.length > 0
      ? { promotionCandidates: raw.promotionCandidates }
      : {}),
    ...(raw.assetContexts !== undefined ? { assetContexts: (raw.assetContexts ?? []).map((asset: any) => trimAssetContext(asset, RECALL_ASSET_CONTENT_MAX)) } : {}),
    ...(raw.degraded !== undefined ? { degraded: raw.degraded } : {}),
    ...(raw.degradation !== undefined ? { degradation: raw.degradation } : {}),
    ...(raw.retrieval !== undefined ? { retrieval: raw.retrieval } : {}),
    ...(raw.warnings !== undefined ? { warnings: raw.warnings } : {}),
    ...(raw.diagnostics?.coverage ? { diagnostics: { coverage: trimCoverage(raw.diagnostics.coverage) } } : {}),
    ...(raw.counts !== undefined ? { counts: raw.counts } : {}),
    ...channelHintOf(raw),
  };
}
