import { localRecallTuning } from "../localEmbeddings";
import { isSecretKeyName, REDACTED_VALUE, redactSecrets } from "../redactSecrets";
import { buildCoverageDiagnostics, buildPromotionCandidates, missingQuestionTerms, type CoverageDiagnostics } from "../recallCoverage";
import { finalizeRecallTimings } from "../recallTimings";
import type { RecallRuntime } from "./types";
import { RECALL_MODE_PRESETS } from "./presets";
import { isRecallMemoryVisible, recallRequestAllowlist, requestProjectIdentity } from "./memoryPolicy";
import { passesStoreCategoryTagFilters } from "./scope";

function redactStringFields<T extends Record<string, any>>(row: T, fields: string[]): T {
  const shaped: Record<string, any> = { ...row };
  for (const field of fields) {
    if (typeof shaped[field] === "string") shaped[field] = redactSecrets(shaped[field]);
  }
  return shaped as T;
}

// Redact every string in a parsed JSON value. A value under a secret-shaped key
// (`password`, `apiKey`, ...) is replaced whole, which is what the key-name
// rules do to `"password": "..."` in flat text. The flag propagates into
// nested objects and arrays, so every leaf under a secret-shaped key is
// redacted (ILL-328 review: `{"apiKey":{"key":"..."}}` must not leak).
function redactJsonValue(value: unknown, underSecretKey = false): unknown {
  if (typeof value === "string") return underSecretKey ? REDACTED_VALUE : redactSecrets(value);
  if (typeof value === "number") return underSecretKey ? REDACTED_VALUE : value;
  if (Array.isArray(value)) return value.map((item) => redactJsonValue(item, underSecretKey));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [
        redactSecrets(key),
        redactJsonValue(item, underSecretKey || isSecretKeyName(key)),
      ]),
    );
  }
  return value;
}

// Metadata is stored as a JSON string. Redact its values and re-serialize so it
// still parses; fall back to flat-string redaction only when it does not parse.
// Unchanged metadata is returned byte-for-byte, not re-serialized.
function redactMetadata(metadata: unknown): unknown {
  if (typeof metadata !== "string") {
    if (!metadata || typeof metadata !== "object") return metadata;
    const redacted = redactJsonValue(metadata);
    return JSON.stringify(redacted) === JSON.stringify(metadata) ? metadata : redacted;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(metadata);
  } catch {
    return redactSecrets(metadata);
  }
  const reserialized = JSON.stringify(redactJsonValue(parsed));
  return reserialized === JSON.stringify(parsed) ? metadata : reserialized;
}

const AGENT_READ_TEXT_FIELDS = ["title", "content", "storedContent", "summary", "passage"] as const;
// String arrays an agent can write back through update, edit and supersede.
// Each element is redacted like flat text (ILL-360).
const AGENT_READ_ARRAY_FIELDS = ["tags", "actionTriggers"] as const;

/**
 * The one response shaper for memory objects returned to agent-authenticated
 * HTTP reads (ILL-328): recall, get, triggers, trace, wake and the KB reads.
 * Redacts secret-shaped text in title, content, summary and metadata (JSON-aware),
 * and in every element of tags and actionTriggers (ILL-360),
 * drops the internal `dedupeText` dedupe key, and flags the object with
 * `redacted: true` and `redactedFields` when any field changed, so a client
 * knows the text is not the stored text. Call it after ranking and dedupe.
 */
export function shapeMemoryForAgentRead<T extends Record<string, any>>(
  memory: T,
): Omit<T, "dedupeText"> & { redacted?: true; redactedFields?: string[] } {
  const { dedupeText: _dedupeText, ...shaped } = memory as T & { dedupeText?: unknown };
  const redactedFields: string[] = [];
  for (const field of AGENT_READ_TEXT_FIELDS) {
    const value = (shaped as Record<string, any>)[field];
    if (typeof value !== "string") continue;
    const redacted = redactSecrets(value);
    if (redacted !== value) {
      (shaped as Record<string, any>)[field] = redacted;
      redactedFields.push(field);
    }
  }
  if ("metadata" in shaped) {
    const redacted = redactMetadata((shaped as Record<string, any>).metadata);
    if (redacted !== (shaped as Record<string, any>).metadata) {
      (shaped as Record<string, any>).metadata = redacted;
      redactedFields.push("metadata");
    }
  }
  for (const field of AGENT_READ_ARRAY_FIELDS) {
    const value = (shaped as Record<string, any>)[field];
    if (!Array.isArray(value)) continue;
    let changed = false;
    const redacted = value.map((item) => {
      if (typeof item !== "string") return item;
      const next = redactSecrets(item);
      if (next !== item) changed = true;
      return next;
    });
    if (changed) {
      (shaped as Record<string, any>)[field] = redacted;
      redactedFields.push(field);
    }
  }
  if (redactedFields.length === 0) return shaped as Omit<T, "dedupeText">;
  return { ...shaped, redacted: true, redactedFields } as Omit<T, "dedupeText"> & {
    redacted: true;
    redactedFields: string[];
  };
}

export function shapeRecallMemoryForHttp<T extends Record<string, any>>(memory: T) {
  const shaped = shapeMemoryForAgentRead(memory);
  return { ...shaped, memoryId: String(memory.memoryId ?? memory._id) };
}

export function shapeAssetContextForHttp<T extends Record<string, any>>(asset: T): T {
  const shaped = redactStringFields(asset, ["title", "summary", "extractedText", "transcript"]);
  if (!Array.isArray(asset.tags)) return shaped;
  return { ...shaped, tags: asset.tags.map((tag: unknown) => (typeof tag === "string" ? redactSecrets(tag) : tag)) };
}

// ILL-1241: `maxContentChars` cuts each returned memory's content to an excerpt so hooks inject less. Search,
// ranking and the answer check still see full content; only the response body is cut.

/** A sentence-end or whitespace cut must keep at least this share of the cap; otherwise the cut is hard at the cap. */
const CUT_MIN_SHARE = 0.9;
// A sentence end: . ! ? before whitespace or the window end, a CJK full stop, exclamation or question mark, or a
// paragraph break (LF or CRLF), whose cut belongs at the start of the blank line.
const SENTENCE_END = /[.!?](?=\s|$)|[\u3002\uff01\uff1f]|\r?\n\r?\n/g;
const isHighSurrogate = (code: number) => code >= 0xd800 && code <= 0xdbff;

/**
 * `text` cut to at most `cap` UTF-16 units (ILL-1241, round 1):
 * 1. at the last sentence or paragraph end, if what it keeps (trailing whitespace trimmed) is at least 90% of the cap;
 * 2. otherwise at the last whitespace, under the same rule;
 * 3. otherwise hard at the cap, never splitting a surrogate pair.
 * A 500 cap therefore never returns fewer than 450 units of text that has them (key facts sit up to 499 chars in).
 * Text within the cap is returned unchanged.
 */
export function excerptContent(text: string, cap: number): string {
  if (text.length <= cap) return text;
  const floor = Math.ceil(cap * CUT_MIN_SHARE);
  // One unit past the cap lets a terminator at cap - 1 see the whitespace after it.
  const window = text.slice(0, cap + 1);
  let sentenceEnd = -1;
  for (const match of window.matchAll(SENTENCE_END)) {
    const end = match[0].startsWith("\n") || match[0].startsWith("\r") ? match.index! : match.index! + 1;
    if (end <= cap) sentenceEnd = end;
  }
  // The floor applies to what is kept after trailing whitespace is trimmed.
  if (sentenceEnd >= floor) {
    const kept = text.slice(0, sentenceEnd).trimEnd();
    if (kept.length >= floor) return kept;
  }
  for (let i = cap; i >= floor; i -= 1) {
    if (/\s/.test(text[i])) {
      const kept = text.slice(0, i).trimEnd();
      if (kept.length >= floor) return kept;
      break; // the whitespace run reaches below the floor; any earlier space keeps less
    }
  }
  const end = isHighSurrogate(text.charCodeAt(cap - 1)) ? cap - 1 : cap;
  return text.slice(0, end);
}

/**
 * The memory with its content cut to `cap`, flagged `contentTruncated: true` with `contentChars` set to the full
 * length. A memory whose content fits, a knowledge-base memory (`knowledgeBaseId`: curated chunks whose claim often
 * closes the chunk; the hooks keep their 1,600-char KB tier), or any memory when `cap` is undefined, is returned as
 * the same object.
 */
export function capMemoryContent<T extends Record<string, any>>(
  memory: T,
  cap: number | undefined,
): T | (T & { contentTruncated: true; contentChars: number }) {
  const content = memory?.content;
  if (cap === undefined || memory?.knowledgeBaseId || typeof content !== "string" || content.length <= cap) return memory;
  return { ...memory, content: excerptContent(content, cap), contentTruncated: true, contentChars: content.length };
}

export function recallFiltersApplied(state: RecallRuntime): string[] {
  const request = state.request;
  return [
    ...(request.channel ? ["channel"] : []),
    ...(request.sessionKey ? ["sessionKey"] : []),
    ...(request.resolvedStores?.length ? ["stores"] : []),
    ...(request.resolvedCategories?.length ? ["categories"] : []),
    ...(request.requestedTags?.length ? ["tags"] : []),
    ...(request.hasKnowledgeBaseScope ? ["knowledgeBaseIds"] : []),
  ];
}

/**
 * Coverage of the ranked memories. Without a strong result, a long list is mostly near misses, so a local profile may
 * return only the first few. A filter or a mode other than general lifts that limit, because the caller then wants what it
 * selects, and so does a missing asked name, or an asked role found only further down, when that is the only reason the answer is weak.
 */
function capWeakResults(state: RecallRuntime, ranked: any[], messageMatches: any[], filtersApplied: string[]) {
  const localTuning = localRecallTuning();
  const diagnose = (rows: any[], lenient = false) => buildCoverageDiagnostics(rows, messageMatches, {
    recallIntent: state.request.recallIntent,
    requestedLimit: state.request.limit,
    query: state.request.query,
    localTuning,
    codeEvidence: ranked,
    lenient,
  });
  const coverage = diagnose(ranked);
  const limits = localTuning?.weakResultLimit;
  const mode = state.request.mode;
  const filtered = filtersApplied.some((name) => name !== "channel" && name !== "sessionKey") ||
    (mode !== "general" && Object.prototype.hasOwnProperty.call(RECALL_MODE_PRESETS, mode));
  if (!limits || coverage.quality !== "weak" || filtered || diagnose(ranked, true).quality === "strong") return withMissingTerms(state, { memories: ranked, coverage });
  const best = Math.max(0, ...ranked.filter((memory) => !memory.knowledgeBaseId).map((memory) => memory.score ?? 0));
  const limit = best >= limits.someFrom ? limits.some : limits.few;
  let own = 0;
  const memories = ranked.filter((memory) => memory.knowledgeBaseId || ++own <= limit);
  return withMissingTerms(state, { memories, coverage: memories.length < ranked.length ? diagnose(memories) : coverage });
}

function withMissingTerms(state: RecallRuntime, result: { memories: any[]; coverage: CoverageDiagnostics }) {
  if (localRecallTuning()?.missingTerms !== true) return result;
  const missingTerms = missingQuestionTerms(state.request.query ?? "", result.memories);
  if (missingTerms.length === 0) return result;
  const sentence = `Question words not found in these memories: ${missingTerms.map((term) => JSON.stringify(term)).join(", ")}. They may be worded differently, so check before you answer.`;
  const note = result.coverage.note ? `${result.coverage.note.replace(/([^.!?\s])\s*$/, "$1.")} ${sentence}` : sentence;
  return { memories: result.memories, coverage: { ...result.coverage, missingTerms, note } };
}

export const RECALL_CHANNEL_HINT =
  "Nothing found without channel: this searched memories saved without a channel and messages outside private channels. A chat keeps its own memories and messages in its channel; if this chat has one, repeat the call with channel set to it.";
export const MESSAGES_CHANNEL_HINT =
  "Nothing found without channel: this searched only messages saved without a channel or in a shared work channel. A chat keeps its own messages in its channel; if this chat has one, repeat the call with channel set to it.";

export const CHANNEL_LESS_NOTICE =
  "Memories saved without a channel are not searched with a channel that has a colon; recall without a channel, or with a bare one such as general, to include them.";

/**
 * A recall in a channel with a colon leaves out memories saved without a channel. When such a recall finds little and the
 * account holds such memories, the coverage note says so, so that the agent does not conclude nothing is stored. It names
 * no memory, count or channel. The check is one indexed read of at most 50 rows, made only on this weak or empty path, and
 * counts only memories that pass the store, category and tag filters. It is skipped when dropping the channel would not
 * bring those memories in: a request limited to named knowledge bases, a session, a project or an agent's own memories,
 * or one that already sees them (the work-channel visibility setting).
 */
export async function addChannelLessNotice(state: RecallRuntime, body: Record<string, any>): Promise<void> {
  const coverage = body.diagnostics?.coverage;
  const { channel, hasKnowledgeBaseScope, scopeToSession } = state.request;
  if (!channel?.includes(":") || !coverage || coverage.quality === "strong") return;
  if (hasKnowledgeBaseScope || scopeToSession || state.agentLayer) return;
  const project = requestProjectIdentity(state.request);
  if (project.projectId || project.repoSlug) return;
  if (isRecallMemoryVisible(undefined, channel, { allowlist: recallRequestAllowlist() })) return;
  const sample = await state.ports.sampleChannelLessMemories?.().catch(() => []) ?? [];
  if (sample.some((memory) => passesStoreCategoryTagFilters(memory, state.request))) coverage.note = [coverage.note?.replace(/([^.!?\s])\s*$/, "$1."), CHANNEL_LESS_NOTICE].filter(Boolean).join(" ");
}

export function buildRecallHttpBody(
  state: RecallRuntime,
  ranked: any[],
  assetContexts: any[],
  filteredMessageMatches: any[],
  shapedCount: number,
): Record<string, unknown> {
  const filtersApplied = recallFiltersApplied(state);
  const { memories, coverage } = capWeakResults(state, ranked, filteredMessageMatches, filtersApplied);
  const promotionCandidates = buildPromotionCandidates(memories, filteredMessageMatches, {
    recallIntent: state.request.recallIntent,
    query: state.request.query,
  });
  const degradation = state.degradation.current();
  // ILL-1241: coverage and promotion candidates above read full content; only the returned memories are cut.
  const maxContentChars = state.request.maxContentChars;
  const foundNothing = memories.length === 0 && assetContexts.length === 0 && filteredMessageMatches.length === 0;
  return {
    memories: maxContentChars === undefined ? memories : memories.map((memory) => capMemoryContent(memory, maxContentChars)),
    assetContexts,
    messageMatches: state.ports.shapeMessages(filteredMessageMatches, state.ports.includeEmbeddings()),
    ...(foundNothing && !state.request.channel && !state.request.hasKnowledgeBaseScope ? { channelHint: RECALL_CHANNEL_HINT } : {}),
    ...(promotionCandidates.length > 0 ? { promotionCandidates } : {}),
    degraded: degradation !== undefined,
    ...(degradation ? { degradation } : {}),
    retrieval: {
      requestedLimit: state.request.limit,
      finalHits: shapedCount - (ranked.length - memories.length),
      assetContexts: assetContexts.length,
      messageMatches: filteredMessageMatches.length,
      messageMatchesAvailable: state.messageMatchesAvailable ?? 0,
      ...(state.messageScan ? { messageScan: state.messageScan } : {}),
      starved: false,
      filtersApplied,
      ...(state.earlyReturn ? { earlyReturn: true as const } : {}),
    },
    diagnostics: {
      ...state.diagnostics,
      coverage,
      timings: finalizeRecallTimings({
        stages: {
          auth: state.timer.get("auth"),
          embed: state.timer.get("embed"),
          vectorSearch: state.timer.get("vectorSearch"),
          lexical: state.timer.get("lexical"),
          kb: state.timer.get("kb"),
          messages: state.timer.get("messages"),
          messagesText: state.timer.get("messagesText"),
          messagesRecent: state.timer.get("messagesRecent"),
          compose: state.timer.get("compose"),
        },
        messageLane: state.messageLane,
        ...(state.diagnostics.rerank ? { rerankMs: state.timer.get("rerank") } : {}),
        totalMs: Date.now() - state.requestStartedAt,
        parallel: true,
      }),
    },
  };
}
