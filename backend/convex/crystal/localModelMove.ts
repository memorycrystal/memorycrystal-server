/**
 * Moves a running local deployment's memory index to another embedding model, local deployments only.
 *
 * The owner starts a move; nothing here runs by itself. The caller repeats `step` until it answers "ready", switching the
 * deployment's model when it answers "claimed", then re-embeds with crystal/vectorlessSweep:sweep, waits until `partsLeft`
 * finds none, and calls `finish`. Each call does one bounded batch and may be repeated after a crash. Vectors of the old
 * model are kept in localModelMoveVectors until `finish`, so a move back before then puts them back instead of
 * re-embedding every memory.
 */
import { getDocumentSize, v } from "convex/values";
import { internalMutation, type MutationCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { sha256Hex } from "./crypto";
import { profileVectorModel, readLocalIndexClaim, resolveLocalEmbeddingProfile } from "./localEmbeddings";
import { deleteMemoryEmbedding, insertMemoryEmbedding } from "./memoryEmbeddingRefs";
import { memoryParts, partText } from "./memoryParts";
import { getMemoryEffectiveText } from "./memoryText";
import { MEMORY_VECTOR_DIMENSIONS, memoryRecallScope } from "./memoryVectors";

/** A quarter of what a local deployment writes in a second: a vector row is up to 24 KiB, a memory row can be far larger. */
const BATCH_BYTES = 1024 * 1024;
const BATCH_ROWS = 64;

function localOnly() {
  if (process.env.CRYSTAL_BACKEND !== "local") throw new Error("Only a local deployment moves its memory index to another model");
}

const size = (...rows: Array<Record<string, any> | null>) => rows.reduce((sum, row) => sum + (row ? getDocumentSize(row) : 0), 0);

const mainTextHash = (memory: Doc<"crystalMemories">) => sha256Hex(JSON.stringify([memory.title, getMemoryEffectiveText(memory)]));

const partsOf = (ctx: MutationCtx, memoryId: Doc<"crystalMemories">["_id"]) =>
  ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).collect();

const keptOf = (ctx: MutationCtx, identity: string, memoryId: Doc<"crystalMemories">["_id"]) =>
  ctx.db.query("localModelMoveVectors").withIndex("by_identity_memory", (q) => q.eq("identity", identity).eq("memoryId", memoryId)).collect();

/**
 * Moves one memory's vector and parts into the kept table, replacing what was kept of it for that model before. Returns
 * the bytes read and written, or null without a change when they exceed `room`.
 */
async function setAside(ctx: MutationCtx, row: Doc<"crystalMemoryEmbeddings">, room: number): Promise<number | null> {
  const memory = await ctx.db.get(row.memoryId);
  const old = await keptOf(ctx, row.model, row.memoryId);
  const parts = await partsOf(ctx, row.memoryId);
  const active = memory !== null && !memory.archived;
  const bytes = size(row, memory, ...old, ...parts) + (active ? size(row, ...parts) : 0) + (memory?.embedding ? size(memory) : 0);
  if (bytes > room) return null;
  for (const kept of old) await ctx.db.delete(kept._id);
  if (active) {
    const keep = { identity: row.model, memoryId: row.memoryId, userId: memory.userId, createdAt: row.createdAt };
    await ctx.db.insert("localModelMoveVectors", { ...keep, textHash: await mainTextHash(memory), embedding: row.embedding });
    for (const part of parts) {
      await ctx.db.insert("localModelMoveVectors", { ...keep, textHash: part.textHash, part: { start: part.start, end: part.end }, embedding: part.embedding });
    }
  }
  for (const part of parts) await ctx.db.delete(part._id);
  await deleteMemoryEmbedding(ctx, row._id);
  // An install from before inline copies were retired has one too; the sweep only reads a memory that has neither.
  if (memory?.embedding) await ctx.db.patch(memory._id, { embedding: undefined });
  return bytes;
}

/**
 * Puts the kept rows of `to` for one memory back, when the memory still has the same text and no newer vector, and drops
 * them. Returns the bytes read and written, or null without a change when they exceed `room`.
 */
async function restore(ctx: MutationCtx, to: string, memoryId: Doc<"crystalMemories">["_id"], room: number): Promise<number | null> {
  const rows = (await keptOf(ctx, to, memoryId)).sort((a, b) => Number(a.part !== undefined) - Number(b.part !== undefined));
  const memory = await ctx.db.get(memoryId);
  const active = memory !== null && !memory.archived ? memory : null;
  const main = active && await ctx.db.query("crystalMemoryEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memoryId)).first();
  const parts = main ? await partsOf(ctx, memoryId) : [];
  const bytes = size(memory, main ?? null, ...parts) + size(...rows) * (active ? 2 : 1);
  if (bytes > room) return null;
  if (active) {
    let current = main ? { createdAt: main.createdAt, recallScope: main.recallScope } : null;
    const present = parts.map(({ textHash, start, end }) => ({ textHash, start, end }));
    const partHash = await sha256Hex(partText(active));
    for (const kept of rows) {
      if (!kept.part) {
        if (current || kept.textHash !== (await mainTextHash(active))) continue;
        const recallScope = memoryRecallScope(active);
        await insertMemoryEmbedding(ctx, {
          memoryId, userId: active.userId, knowledgeBaseId: active.knowledgeBaseId,
          conversationUserId: active.knowledgeBaseId === undefined ? active.userId : undefined,
          recallScope, embedding: kept.embedding, model: kept.identity, dimensions: MEMORY_VECTOR_DIMENSIONS, createdAt: kept.createdAt,
        });
        current = { createdAt: kept.createdAt, recallScope };
        continue;
      }
      // Parts follow their memory's vector, which goes back first; a fresh vector brings its own parts.
      if (!current || current.createdAt !== kept.createdAt || kept.textHash !== partHash) continue;
      if (present.some((part) => part.textHash !== kept.textHash || (part.start === kept.part!.start && part.end === kept.part!.end))) continue;
      await ctx.db.insert("localMemoryPartEmbeddings", {
        memoryId, userId: active.userId, knowledgeBaseId: active.knowledgeBaseId,
        conversationUserId: active.knowledgeBaseId === undefined ? active.userId : undefined,
        recallScope: current.recallScope, textHash: kept.textHash, start: kept.part.start, end: kept.part.end, embedding: kept.embedding,
      });
      present.push({ textHash: kept.textHash, ...kept.part });
    }
  }
  for (const kept of rows) await ctx.db.delete(kept._id);
  return bytes;
}

/**
 * One batch of a move to the vector identity `to`:
 * - "aside": vectors of other models went into the kept table (recall finds those memories by their words meanwhile);
 * - "claimed": none are left and the index is claimed for `to`; switch the deployment to that model, then call again;
 * - "restore": kept vectors of `to` went back (a move back);
 * - "ready": re-embed what has no vector, then `finish`.
 */
export const step = internalMutation({
  args: { to: v.string() },
  handler: async (ctx, { to }): Promise<{ phase: "aside" | "claimed" | "restore" | "ready" }> => {
    localOnly();
    const claim = await ctx.db.query("localEmbeddingIndex").withIndex("by_marker", (q) => q.eq("marker", "singleton")).unique();
    if (!claim) throw new Error("This deployment's memory index is not claimed for a model");
    if (claim.identity !== to) {
      let bytes = 0;
      const rows = await ctx.db.query("crystalMemoryEmbeddings").take(BATCH_ROWS);
      for (const row of rows) {
        const used = bytes < BATCH_BYTES ? await setAside(ctx, row, bytes === 0 ? Infinity : BATCH_BYTES - bytes) : null;
        if (used === null) return { phase: "aside" };
        bytes += used;
      }
      if (rows.length > 0) return { phase: "aside" };
      // Parts only exist beside a memory's vector; any left belong to none.
      const strays = await ctx.db.query("localMemoryPartEmbeddings").take(BATCH_ROWS * 4);
      for (const part of strays) await ctx.db.delete(part._id);
      if (strays.length > 0) return { phase: "aside" };
      for (const cached of await ctx.db.query("localQueryEmbeddingCache").take(512)) await ctx.db.delete(cached._id);
      await ctx.db.patch(claim._id, { identity: to, claimedAt: Date.now() });
      return { phase: "claimed" };
    }
    const profile = resolveLocalEmbeddingProfile();
    if (!profile || profileVectorModel(profile) !== to) return { phase: "claimed" };
    // A memory's kept rows go back together, so a move reversed between batches never keeps only some of its parts.
    for (let bytes = 0; bytes < BATCH_BYTES; ) {
      const next = await ctx.db.query("localModelMoveVectors").withIndex("by_identity_memory", (q) => q.eq("identity", to)).first();
      if (!next) return { phase: bytes > 0 ? "restore" : "ready" };
      const used = await restore(ctx, to, next.memoryId, bytes === 0 ? Infinity : BATCH_BYTES - bytes);
      if (used === null) break;
      bytes += used;
    }
    return { phase: "restore" };
  },
});

/** Drops one batch of the kept vectors of other models, once the move to `to` is complete. */
export const finish = internalMutation({
  args: { to: v.string() },
  handler: async (ctx, { to }): Promise<{ done: boolean }> => {
    localOnly();
    if ((await readLocalIndexClaim(ctx.db)) !== to) throw new Error(`The memory index is not claimed for ${to}`);
    if (await ctx.db.query("localModelMoveVectors").withIndex("by_identity_memory", (q) => q.eq("identity", to)).first()) {
      throw new Error("Kept vectors of the new model are not back yet; repeat step first");
    }
    const rows = await ctx.db.query("localModelMoveVectors").take(BATCH_ROWS * 4);
    let bytes = 0;
    for (const row of rows) {
      if (bytes >= BATCH_BYTES) break;
      bytes += row.embedding.length * 8;
      await ctx.db.delete(row._id);
    }
    return { done: rows.length === 0 };
  },
});

/**
 * One page of the memories whose vector is in place but whose parts are not yet made from their current text. With
 * `queue` their part jobs are queued again, for a job that a restart lost.
 */
export const partsLeft = internalMutation({
  args: { cursor: v.union(v.string(), v.null()), queue: v.boolean() },
  handler: async (ctx, { cursor, queue }): Promise<{ left: number; nextCursor: string | null }> => {
    localOnly();
    const page = await ctx.db.query("crystalMemories").paginate({ cursor, numItems: BATCH_ROWS, maximumBytesRead: BATCH_BYTES });
    const left = [];
    for (const memory of page.page) {
      const text = partText(memory);
      if (memory.archived || memoryParts(memory, text).length === 0) continue;
      if (!(await ctx.db.query("crystalMemoryEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memory._id)).first())) continue;
      const part = await ctx.db.query("localMemoryPartEmbeddings").withIndex("by_memoryId", (q) => q.eq("memoryId", memory._id)).first();
      if (part?.textHash !== (await sha256Hex(text))) left.push(memory._id);
    }
    if (queue && left.length > 0) {
      await ctx.scheduler.runAfter(0, internal.crystal.memoryPartEmbedder.embedMemoryParts, { memoryIds: left, attempt: 0 });
    }
    return { left: left.length, nextCursor: page.isDone ? null : page.continueCursor };
  },
});
