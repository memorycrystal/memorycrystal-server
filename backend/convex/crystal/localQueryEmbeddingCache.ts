/**
 * ILL-1658: a persistent query-embedding cache for the local Ollama profile.
 *
 * Every Convex request starts with an empty module state, so the in-memory
 * cache in embeddings.ts never answers a second CLI recall: each repeat sent the
 * same query to Ollama again. This table keeps recent query vectors between
 * requests on a local deployment (CRYSTAL_BACKEND=local) only; hosted
 * deployments never read or write it.
 *
 * - The key is a SHA-256 of the vector identity, the digest pin, the purpose,
 *   the user and the exact query text. No query text is stored (the userId is,
 *   so account purge can delete a user's rows), and a different
 *   model, pin, purpose or user never shares a row.
 * - Rows expire after LOCAL_QUERY_EMBEDDING_CACHE_TTL_MS and the table holds at
 *   most LOCAL_QUERY_EMBEDDING_CACHE_MAX_ENTRIES rows: each write evicts the
 *   oldest rows.
 * - Callers fail open: a failed read or write only costs an embedding request.
 * - A hit is not proof of the model: with a pinned digest, embeddings.ts proves
 *   the pin through /api/tags before serving a cached vector (ILL-1651).
 */
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { sha256Hex } from "./crypto";
import type { EmbeddingPurpose, LocalOllamaProfile } from "./localEmbeddings";

export const LOCAL_QUERY_EMBEDDING_CACHE_TTL_MS = 60 * 60 * 1000;
export const LOCAL_QUERY_EMBEDDING_CACHE_MAX_ENTRIES = 256;
/** Expired rows deleted per write, oldest first. */
const EXPIRED_SWEEP_BATCH = 16;
const TABLE = "localQueryEmbeddingCache";

const isLocalBackend = () => process.env.CRYSTAL_BACKEND === "local";

/** The opaque row key for one exact input under one profile, purpose and user. */
export async function localQueryEmbeddingCacheKey(
  profile: LocalOllamaProfile,
  purpose: EmbeddingPurpose,
  userId: string,
  input: string,
): Promise<string> {
  return sha256Hex(JSON.stringify(["ill-1658-v1", profile.vectorModel, profile.digest ?? null, purpose, userId, input]));
}

/**
 * The cached native vector for a key, or null when absent or expired at `now`. The caller passes the time: a query
 * result can be served from Convex's query cache, which would not notice a row expiring.
 */
export const get = internalQuery({
  args: { key: v.string(), now: v.number() },
  handler: async (ctx, { key, now }): Promise<number[] | null> => {
    if (!isLocalBackend()) return null;
    const row = await ctx.db.query(TABLE).withIndex("by_key", (q) => q.eq("key", key)).first();
    return row && row.expiresAt > now ? row.vector : null;
  },
});

/**
 * Stores a native vector under a key (a live row for the key is kept: the first writer wins), deletes expired rows
 * and evicts the oldest rows past the cap. Live rows hold distinct sequence numbers within the last MAX_ENTRIES
 * issued, so the table never holds more than MAX_ENTRIES rows.
 */
export const put = internalMutation({
  args: { key: v.string(), userId: v.string(), vector: v.array(v.float64()) },
  handler: async (ctx, { key, userId, vector }): Promise<void> => {
    if (!isLocalBackend()) return;
    const now = Date.now();
    for (const row of await ctx.db.query(TABLE).withIndex("by_seq").take(EXPIRED_SWEEP_BATCH)) {
      if (row.expiresAt <= now) await ctx.db.delete(row._id);
    }
    const existing = await ctx.db.query(TABLE).withIndex("by_key", (q) => q.eq("key", key)).first();
    if (existing && existing.expiresAt > now) return;
    if (existing) await ctx.db.delete(existing._id);
    const newest = await ctx.db.query(TABLE).withIndex("by_seq").order("desc").first();
    const seq = (newest?.seq ?? 0) + 1;
    await ctx.db.insert(TABLE, { key, userId, vector, expiresAt: now + LOCAL_QUERY_EMBEDDING_CACHE_TTL_MS, seq });
    for (;;) {
      const oldest = await ctx.db.query(TABLE).withIndex("by_seq").first();
      if (!oldest || seq - oldest.seq < LOCAL_QUERY_EMBEDDING_CACHE_MAX_ENTRIES) break;
      await ctx.db.delete(oldest._id);
    }
  },
});

export const lastEmbeddingAt = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }): Promise<number | null> => {
    if (!isLocalBackend()) return null;
    const query = await ctx.db.query(TABLE).withIndex("by_user", (q) => q.eq("userId", userId)).order("desc").first();
    return query?._creationTime ?? null;
  },
});

type CacheCtx = Pick<ActionCtx, "runQuery" | "runMutation">;

/** Reads a cached native vector; any failure is a miss. */
export async function readLocalQueryEmbedding(ctx: CacheCtx, key: string): Promise<number[] | null> {
  try {
    return await ctx.runQuery(internal.crystal.localQueryEmbeddingCache.get, { key, now: Date.now() });
  } catch {
    console.warn("[embeddings] local_query_cache_read_failures=1");
    return null;
  }
}

/** Stores a native vector; a failure is logged and otherwise ignored. */
export async function storeLocalQueryEmbedding(ctx: CacheCtx, key: string, userId: string, vector: number[]): Promise<void> {
  try {
    await ctx.runMutation(internal.crystal.localQueryEmbeddingCache.put, { key, userId, vector });
  } catch {
    console.warn("[embeddings] local_query_cache_write_failures=1");
  }
}
