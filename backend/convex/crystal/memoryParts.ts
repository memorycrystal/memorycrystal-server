/**
 * Part vectors for long memories, local Ollama profiles only.
 *
 * A local embedding model reads about 2,048 tokens and turns them into one vector, so a fact further down a long
 * memory, or one sentence among many, is not found by meaning. A long memory therefore also gets one vector for each
 * part of its text. Recall searches both and keeps a memory's best score. Hosted deployments never write or read these
 * rows. memoryPartEmbedder.ts makes the vectors; this module stays small because recall loads it.
 */
import { v } from "convex/values";
import { internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc, Id } from "../_generated/dataModel";
import { resolveLocalEmbeddingProfile, type LocalOllamaProfile } from "./localEmbeddings";
import { getMemoryEffectiveText } from "./memoryText";
import { sha256Hex } from "./crypto";

/** The native vector length of the part index. Every supported local model has it. */
export const PART_DIMENSIONS = 768;
/** A shorter text is served well by its one vector. */
export const PART_TEXT_MINIMUM = 2_000;
/** With parts beside it, the memory's own vector only has to say what the memory is about, and is ready sooner. */
export const MAIN_VECTOR_CHARS = 4_000;
const PART_CHARS = 800;
const PART_OVERLAP = 120;
/** Enough for the longest memory that a save accepts (50,000 characters). */
const MAX_PARTS = 120;
const PART_SEARCH_LIMIT = 48;

/** The profile when this deployment keeps part vectors, else null. */
export function memoryPartsProfile(): LocalOllamaProfile | null {
  if (process.env.CRYSTAL_BACKEND !== "local") return null;
  const profile = resolveLocalEmbeddingProfile();
  return profile?.kind === "ollama" && profile.nativeDimensions === PART_DIMENSIONS ? profile : null;
}

export const needsParts = (text: string): boolean => text.length >= PART_TEXT_MINIMUM;

/** The text a memory's own vector is made from. */
export function mainVectorText(text: string): string {
  return text.length > MAIN_VECTOR_CHARS && memoryPartsProfile() ? cutAt(text, 0, MAIN_VECTOR_CHARS).text : text;
}

/** The part of `text` that starts at `start`, ended at a paragraph, sentence or word where one is near the limit. */
function cutAt(text: string, start: number, size: number): { text: string; end: number } {
  if (start + size >= text.length) return { text: text.slice(start), end: text.length };
  const window = text.slice(start, start + size);
  const least = Math.floor(size * 0.6);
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
export function splitIntoParts(text: string): Array<{ start: number; end: number; text: string }> {
  const parts: Array<{ start: number; end: number; text: string }> = [];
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
  if (!needsParts(getMemoryEffectiveText(memory))) return;
  await ctx.scheduler.runAfter(0, internal.crystal.memoryPartEmbedder.embedMemoryParts, { memoryId: memory._id, attempt: 0 });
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
    const text = getMemoryEffectiveText(memory);
    if (!needsParts(text)) return null;
    const textHash = await sha256Hex(text);
    const existing = await ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
    if (existing?.textHash === textHash) return null;
    return { userId: memory.userId, title: memory.title, text, textHash };
  },
});

/** Replaces a memory's parts, unless its text changed while they were made. */
export const replaceMemoryParts = internalMutation({
  args: {
    memoryId: v.id("crystalMemories"),
    textHash: v.string(),
    parts: v.array(v.object({ start: v.number(), end: v.number(), embedding: v.array(v.float64()) })),
  },
  handler: async (ctx, { memoryId, textHash, parts }) => {
    const memory = await ctx.db.get(memoryId);
    if (!memory || memory.archived || (await sha256Hex(getMemoryEffectiveText(memory))) !== textHash) return { written: 0 };
    // The memory's own vector row holds the scope that recall filters by, so both always agree.
    const main = await ctx.db.query("crystalMemoryEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
    if (!main) return { written: 0 };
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

export type MemoryPartHit = { memoryId: Id<"crystalMemories">; score: number; passage?: string; memory?: Record<string, any> };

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
  handler: async (ctx, args): Promise<MemoryPartHit[]> => {
    if (!args.userId && !args.knowledgeBaseId) throw new Error("recall hydration requires scope");
    const hits = new Map<string, MemoryPartHit>();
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
      hits.set(part.memoryId, {
        memoryId: memory._id,
        score: args.scores[index] ?? 0,
        // The first part is the start of the content, which every result shows.
        ...(part.start > 0 ? { passage: getMemoryEffectiveText(memory).slice(part.start, part.end).trim() } : {}),
        ...(args.includeMemory ? { memory: rest } : {}),
      });
    }
    return [...hits.values()];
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
  return ctx.runQuery(internal.crystal.memoryParts.hydratePartHits, {
    partIds: raw.map((hit: any) => hit._id),
    scores: raw.map((hit: any) => hit._score),
    userId: args.userId,
    knowledgeBaseId: args.knowledgeBaseId,
    excludeKnowledgeBase: args.excludeKnowledgeBase,
    ...(args.includeMemory ? { includeMemory: true } : {}),
  });
}

/** Each memory once with its better score, best first. The passage is kept only when the part won. */
export function mergePartHits<T extends { memoryId: Id<"crystalMemories">; score: number }>(
  hits: T[], parts: MemoryPartHit[],
): Array<T | MemoryPartHit> {
  if (parts.length === 0) return hits;
  const merged = new Map<string, T | MemoryPartHit>(hits.map((hit) => [String(hit.memoryId), hit]));
  for (const part of parts) {
    const whole = merged.get(String(part.memoryId));
    if (!whole || part.score > whole.score) merged.set(String(part.memoryId), part);
  }
  return [...merged.values()].sort((left, right) => right.score - left.score);
}
