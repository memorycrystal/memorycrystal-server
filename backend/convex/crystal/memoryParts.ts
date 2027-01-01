/**
 * Part vectors, local Ollama profiles only.
 *
 * A local embedding model reads about 2,048 tokens and turns them into one vector, so a fact further down a long
 * memory, or one sentence among many, is not found by meaning. A long memory therefore also gets one vector for each
 * part of its text. Recall searches both and keeps a memory's best score. Hosted deployments never write or read these
 * rows. memoryPartEmbedder.ts makes the vectors; this module stays small because recall loads it.
 *
 * With embeddinggemma a shorter memory of several sentences gets a vector for each of them too. One vector mixes the
 * sentences, so a question about one of them can rank a memory on a neighbouring topic first. On a running server the
 * right memory came first in 0.95 instead of 0.93 of the questions of one 80-memory set, and in 0.92 as before of a second.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { localRecallTuning, resolveLocalEmbeddingProfile, type LocalOllamaProfile } from "./localEmbeddings";
import { getMemoryEffectiveText, isRawContentTombstone } from "./memoryText";
import { sha256Hex } from "./crypto";

/** The native vector length of the part index. Every supported local model has it. */
export const PART_DIMENSIONS = 768;
/** A shorter text is served well by its one vector. */
export const PART_TEXT_MINIMUM = 2_000;
/** With parts beside it, the memory's own vector only has to say what the memory is about, and is ready sooner. */
export const MAIN_VECTOR_CHARS = 4_000;
const PART_CHARS = 800;
const PART_OVERLAP = 120;
const EARLIEST_CUT = 0.6;
/** Enough for the longest memory that a save accepts (50,000 characters, up to 100,000 UTF-16 units), even when every part ends early. */
const MAX_PARTS = Math.ceil(100_000 / (Math.floor(PART_CHARS * EARLIEST_CUT) - PART_OVERLAP)) + 1;
const PART_SEARCH_LIMIT = 64;
/** A shorter sentence is embedded together with the next one. */
const SENTENCE_MINIMUM = 80;
/** At most about this many parts for a memory below PART_TEXT_MINIMUM. */
const SENTENCE_PARTS = 6;
/** The parts of a short memory only refine its rank, so they wait until a burst of saves and the recalls after it are over. */
const SENTENCE_DELAY_MS = 20_000;

/** The profile when this deployment keeps part vectors, else null. */
export function memoryPartsProfile(): LocalOllamaProfile | null {
  if (process.env.CRYSTAL_BACKEND !== "local") return null;
  const profile = resolveLocalEmbeddingProfile();
  return profile?.kind === "ollama" && profile.nativeDimensions === PART_DIMENSIONS ? profile : null;
}

type TextPart = { start: number; end: number; text: string };

/** The sentences of a short text, small ones joined. One part would only repeat the memory's own vector. */
export function splitIntoSentences(text: string): TextPart[] {
  const least = Math.max(SENTENCE_MINIMUM, Math.ceil(text.length / SENTENCE_PARTS));
  const parts: TextPart[] = [];
  let start = 0;
  const add = (end: number) => {
    if (text.slice(start, end).trim()) parts.push({ start, end, text: text.slice(start, end) });
    start = end;
  };
  for (const match of text.matchAll(/[.!?]\s+|[。！？]|\n+/g)) {
    const end = match.index + match[0].length;
    if (end - start >= least && text.length - end >= least) add(end);
  }
  add(text.length);
  return parts.length > 1 ? parts : [];
}

/** The text a memory's parts are cut from: the whole content while retention keeps it, else the text its own vector has. */
export function partText(memory: Doc<"crystalMemories">): string {
  const content = memory.content?.trim() ?? "";
  return content && !isRawContentTombstone(content) && !memory.rawContentWipedAt ? content : getMemoryEffectiveText(memory);
}

/** The parts a memory gets a vector for. Knowledge base chunks are already cut to size. */
export function memoryParts(memory: { knowledgeBaseId?: unknown }, text: string): TextPart[] {
  if (text.length >= PART_TEXT_MINIMUM) return splitIntoParts(text);
  return localRecallTuning()?.sentenceParts && memory.knowledgeBaseId === undefined ? splitIntoSentences(text) : [];
}

/** The text a memory's own vector is made from. */
export function mainVectorText(text: string): string {
  return text.length > MAIN_VECTOR_CHARS && memoryPartsProfile() ? cutAt(text, 0, MAIN_VECTOR_CHARS).text : text;
}

/** The part of `text` that starts at `start`, ended at a paragraph, sentence or word where one is near the limit. */
function cutAt(text: string, start: number, size: number): { text: string; end: number } {
  if (start + size >= text.length) return { text: text.slice(start), end: text.length };
  const window = text.slice(start, start + size);
  const least = Math.floor(size * EARLIEST_CUT);
  let length = 0;
  for (const boundary of [/\n\s*\n/g, /[.!?](?=\s)|[。!?]|\n/g, /\s/g]) {
    for (const match of window.matchAll(boundary)) length = match.index + match[0].length;
    if (length >= least) break;
    length = 0;
  }
  if (!length) length = /[\ud800-\udbff]$/.test(window) ? size - 1 : size;
  return { text: window.slice(0, length), end: start + length };
}

/** Overlapping parts that cover the text in order. A fact on a border is whole in one of its two parts. */
export function splitIntoParts(text: string): TextPart[] {
  const parts: TextPart[] = [];
  let start = 0;
  while (start < text.length && parts.length < MAX_PARTS) {
    const part = cutAt(text, start, PART_CHARS);
    if (part.text.trim()) parts.push({ start, end: part.end, text: part.text });
    if (part.end >= text.length) break;
    // The overlap starts after a space, so no part begins inside a word.
    const back = part.end - PART_OVERLAP;
    const space = text.slice(back, part.end).search(/\s/);
    start = space < 0 ? (/[\udc00-\udfff]/.test(text[back]) ? back + 1 : back) : back + space + 1;
  }
  return parts;
}

type PartScope = { userId: string; knowledgeBaseId?: Id<"knowledgeBases">; recallScope?: string };

const rowsOf = (ctx: any, memoryId: Id<"crystalMemories">): Promise<Array<Doc<"localMemoryPartEmbeddings">>> =>
  ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q: any) => q.eq("memoryId", memoryId)).collect();

/** Called wherever a memory's own vector is removed. Hosted deployments return without a read. */
export async function deleteMemoryParts(ctx: any, memoryId: Id<"crystalMemories">): Promise<void> {
  if (process.env.CRYSTAL_BACKEND !== "local") return;
  for (const row of await rowsOf(ctx, memoryId)) await ctx.db.delete(row._id);
}

/** Called in the transaction that writes a memory's own vector: old parts go, and a long text gets new ones. */
export async function refreshMemoryParts(ctx: any, memory: Doc<"crystalMemories">): Promise<void> {
  if (!memoryPartsProfile()) return;
  await deleteMemoryParts(ctx, memory._id);
  const text = partText(memory);
  if (memoryParts(memory, text).length === 0) return;
  await ctx.scheduler.runAfter(text.length >= PART_TEXT_MINIMUM ? 0 : SENTENCE_DELAY_MS, internal.crystal.memoryPartEmbedder.embedMemoryParts, { memoryIds: [memory._id], attempt: 0 });
}

export async function syncMemoryPartScope(ctx: any, memoryId: Id<"crystalMemories">, recallScope: string | undefined): Promise<void> {
  if (process.env.CRYSTAL_BACKEND !== "local") return;
  for (const row of await rowsOf(ctx, memoryId)) {
    if (row.recallScope !== recallScope) await ctx.db.patch(row._id, { recallScope });
  }
}

/** What the embedder needs, or null when there is nothing left to do. */
export const partSource = internalQuery({
  args: { memoryId: v.id("crystalMemories") },
  handler: async (ctx, { memoryId }) => {
    const memory = await ctx.db.get(memoryId);
    if (!memory || memory.archived) return null;
    const text = partText(memory);
    const parts = memoryParts(memory, text);
    if (parts.length === 0) return null;
    const textHash = await sha256Hex(text);
    const existing = await ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
    if (existing?.textHash === textHash) return null;
    return { userId: memory.userId, title: memory.title, parts, textHash };
  },
});

/** Replaces a memory's parts, unless its text changed while they were made. */
export const replaceMemoryParts = internalMutation({
  args: {
    memoryId: v.id("crystalMemories"),
    textHash: v.string(),
    parts: v.array(v.object({ start: v.number(), end: v.number(), embedding: v.array(v.float64()) })),
    model: v.optional(v.string()),
  },
  handler: async (ctx, { memoryId, textHash, parts, model }) => {
    const memory = await ctx.db.get(memoryId);
    if (!memory || memory.archived || (await sha256Hex(partText(memory))) !== textHash) return { written: 0 };
    // The memory's own vector row holds the scope that recall filters by, so both always agree.
    const main = await ctx.db.query("crystalMemoryEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
    if (!main || (model !== undefined && main.model !== model)) return { written: 0 };
    await deleteMemoryParts(ctx, memoryId);
    const scope: PartScope & { conversationUserId?: string } = {
      userId: memory.userId,
      knowledgeBaseId: memory.knowledgeBaseId,
      conversationUserId: memory.knowledgeBaseId === undefined ? memory.userId : undefined,
      recallScope: main.recallScope,
    };
    for (const part of parts) await ctx.db.insert("localMemoryPartEmbeddings", { memoryId, textHash, ...scope, ...part });
    return { written: parts.length };
  },
});

export type MemoryPartHit = {
  memoryId: Id<"crystalMemories">;
  score: number;
  passage?: string;
  /** Set for a sentence of a short memory, which counts together with the whole. */
  sentence?: true;
  memory?: Record<string, any>;
};

/** Each found memory once, with its best part. The memory row decides what the caller may see, not the filter. */
export const hydratePartHits = internalQuery({
  args: {
    partIds: v.array(v.id("localMemoryPartEmbeddings")),
    scores: v.array(v.number()),
    userId: v.optional(v.string()),
    knowledgeBaseId: v.optional(v.id("knowledgeBases")),
    excludeKnowledgeBase: v.optional(v.boolean()),
    includeMemory: v.optional(v.boolean()),
  },
  handler: async (ctx, args): Promise<{ hits: MemoryPartHit[]; stale: Array<Id<"crystalMemories">> }> => {
    if (!args.userId && !args.knowledgeBaseId) throw new Error("recall hydration requires scope");
    const hits = new Map<string, MemoryPartHit>();
    const hashes = new Map<string, string>();
    const stale = new Set<Id<"crystalMemories">>();
    // Vector search returns the best part first.
    for (let index = 0; index < args.partIds.length; index += 1) {
      const part = await ctx.db.get(args.partIds[index]);
      if (!part || hits.has(part.memoryId)) continue;
      const memory = await ctx.db.get(part.memoryId);
      if (!memory || memory.archived) continue;
      if (args.userId && memory.userId !== args.userId) continue;
      if (args.excludeKnowledgeBase && memory.knowledgeBaseId !== undefined) continue;
      if (args.knowledgeBaseId && memory.knowledgeBaseId !== args.knowledgeBaseId) continue;
      const { embedding: _embedding, ...rest } = memory;
      const text = partText(memory);
      const textHash = hashes.get(memory._id) ?? (await sha256Hex(text));
      hashes.set(memory._id, textHash);
      if (part.textHash !== textHash) {
        stale.add(memory._id);
        continue;
      }
      const sentence = text.length < PART_TEXT_MINIMUM;
      hits.set(part.memoryId, {
        memoryId: memory._id,
        score: args.scores[index] ?? 0,
        ...(sentence ? { sentence: true as const } : { passage: text.slice(part.start, part.end).trim() }),
        ...(args.includeMemory ? { memory: rest } : {}),
      });
    }
    return { hits: [...hits.values()], stale: [...stale] };
  },
});

/** Parts made from an earlier text of their memory go, and its current text gets new ones. */
export const refreshStaleParts = internalMutation({
  args: { memoryIds: v.array(v.id("crystalMemories")) },
  handler: async (ctx, { memoryIds }) => {
    for (const memoryId of memoryIds) {
      const memory = await ctx.db.get(memoryId);
      if (!memory || memory.archived) continue;
      const first = await ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
      if (first && first.textHash !== (await sha256Hex(partText(memory)))) await refreshMemoryParts(ctx, memory);
    }
  },
});

/** The memories whose parts are nearest to the query. `filter` is the one the memory index is searched with. */
export async function searchMemoryParts(
  ctx: any,
  args: {
    vector: number[];
    filter: (q: any) => any;
    userId?: string;
    knowledgeBaseId?: Id<"knowledgeBases">;
    excludeKnowledgeBase?: boolean;
    includeMemory?: boolean;
  },
): Promise<MemoryPartHit[]> {
  if (!memoryPartsProfile()) return [];
  const raw = await ctx.vectorSearch("localMemoryPartEmbeddings", "by_embedding", {
    // Local vectors are zero-extended for the memory index, so the native vector is the start of it.
    vector: args.vector.slice(0, PART_DIMENSIONS),
    limit: PART_SEARCH_LIMIT,
    filter: args.filter,
  });
  if (raw.length === 0) return [];
  const { hits, stale } = await ctx.runQuery(internal.crystal.memoryParts.hydratePartHits, {
    partIds: raw.map((hit: any) => hit._id),
    scores: raw.map((hit: any) => hit._score),
    userId: args.userId,
    knowledgeBaseId: args.knowledgeBaseId,
    excludeKnowledgeBase: args.excludeKnowledgeBase,
    ...(args.includeMemory ? { includeMemory: true } : {}),
  });
  if (stale.length > 0) await ctx.scheduler.runAfter(0, internal.crystal.memoryParts.refreshStaleParts, { memoryIds: stale });
  return hits;
}

/**
 * Each memory once, best first. A long memory keeps its better score and always the passage of its best part, which may
 * lie past the text an answer shows. A sentence of a short memory lifts the memory's score half way to its own: alone it
 * lacks the context that the whole has.
 */
export function mergePartHits<T extends { memoryId: Id<"crystalMemories">; score: number }>(
  hits: T[], parts: MemoryPartHit[],
): Array<T | Omit<MemoryPartHit, "sentence">> {
  if (parts.length === 0) return hits;
  const merged = new Map<string, T | Omit<MemoryPartHit, "sentence">>(hits.map((hit) => [String(hit.memoryId), hit]));
  // A memory outside the search window scored at most as much as the last one inside it.
  const least = hits.reduce((low, hit) => Math.min(low, hit.score), Infinity);
  for (const { sentence, ...part } of parts) {
    const whole = merged.get(String(part.memoryId));
    if (sentence) {
      const score = Math.min(part.score, (part.score + (whole?.score ?? Math.min(least, part.score))) / 2);
      if (!whole || part.score > whole.score) merged.set(String(part.memoryId), { ...(whole ?? part), score });
    } else if (!whole || part.score > whole.score) merged.set(String(part.memoryId), part);
    else if (part.passage) merged.set(String(part.memoryId), { ...whole, passage: part.passage });
  }
  return [...merged.values()].sort((left, right) => right.score - left.score);
}
