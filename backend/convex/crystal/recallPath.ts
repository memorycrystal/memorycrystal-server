/**
 * The small functions that every request or every recall calls. Convex loads the whole module of a function for each
 * call, so they live here and not in the large `mcp` and `recall` modules, which still export them under their old names
 * for jobs that were scheduled before the move.
 */
import { v } from "convex/values";
import type { Id } from "../_generated/dataModel";
import { internalMutation, internalQuery } from "../_generated/server";
import { applyDashboardTotalsDelta } from "./dashboardTotals";
import { checkKeyAndAccountWindows, type RateLimitResult } from "./httpAuth";
import { withBothNumberForms } from "./localEmbeddings";
import { MEMORY_TEXT_PAGE_SIZE } from "./recallEngine/limits";

export const checkKeyAndAccountRateLimit = internalMutation({
  args: { userId: v.string(), key: v.optional(v.string()) },
  handler: async (ctx, { userId, key }): Promise<RateLimitResult> =>
    checkKeyAndAccountWindows(ctx, userId, key),
});

export const writeAuditLog = internalMutation({
  args: {
    userId: v.string(),
    keyHash: v.string(),
    action: v.string(),
    ts: v.number(),
    actorUserId: v.optional(v.string()),
    effectiveUserId: v.optional(v.string()),
    targetUserId: v.optional(v.string()),
    targetType: v.optional(v.string()),
    targetId: v.optional(v.string()),
    meta: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("crystalAuditLog", args);
  },
});

function recallAccessFreshnessMs(): number {
  const configured = Number(process.env.MC_RECALL_ACCESS_FRESHNESS_MS ?? 0);
  return Number.isFinite(configured) && configured > 0
    ? Math.trunc(configured)
    : 0;
}

export const bumpAccessCounts = internalMutation({
  args: { memoryIds: v.array(v.string()) },
  handler: async (ctx, { memoryIds }) => {
    const now = Date.now();
    const freshnessMs = recallAccessFreshnessMs();
    const recallDeltasByUser = new Map<
      string,
      { activeRecallCountDelta: number; activeRecalledMemoriesDelta: number }
    >();

    for (const id of new Set(memoryIds)) {
      const doc = (await ctx.db.get(id as any)) as {
        userId?: string;
        archived?: boolean;
        accessCount?: number;
        lastAccessedAt?: number;
      } | null;
      if (!doc) continue;
      // Self-hosted deployments can coalesce repeated hits for a short window.
      // Apart from reducing write amplification, this lets an OCC retry observe
      // the winning mutation's fresh timestamp and return without fighting the
      // same hot memory document again.
      if (
        freshnessMs > 0 &&
        typeof doc.lastAccessedAt === "number" &&
        now - doc.lastAccessedAt < freshnessMs
      ) {
        continue;
      }
      const previousAccessCount = doc.accessCount ?? 0;
      await ctx.db.patch(id as any, {
        accessCount: previousAccessCount + 1,
        lastAccessedAt: now,
        lastRecalledAt: now,
      });
      if (!doc.userId || doc.archived) continue;

      const currentDelta = recallDeltasByUser.get(doc.userId) ?? {
        activeRecallCountDelta: 0,
        activeRecalledMemoriesDelta: 0,
      };
      currentDelta.activeRecallCountDelta += 1;
      if (previousAccessCount === 0) {
        currentDelta.activeRecalledMemoriesDelta += 1;
      }
      recallDeltasByUser.set(doc.userId, currentDelta);
    }

    for (const [userId, delta] of recallDeltasByUser) {
      await applyDashboardTotalsDelta(ctx, userId, delta);
    }
  },
});

/**
 * One search index, one paginate, ids only. With RECALL_FILTER_REFILL on, the recall action loops this to
 * 256 hits per index only when the checks applied to the first window before
 * ranking (visibility, project, store, category and tag filters, the
 * cross-session filter, the identifier-conflict exclusion and rows without
 * usable content) removed more than half of its unique ids.
 */
export const searchMemoryTextIndexPage = internalQuery({
  args: {
    userId: v.string(),
    query: v.string(),
    index: v.union(v.literal("content"), v.literal("title"), v.literal("recallText")),
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
    knowledgeBaseId: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    const query = withBothNumberForms(args.query);
    const pageSize = Math.min(MEMORY_TEXT_PAGE_SIZE, Math.max(1, Math.trunc(args.pageSize ?? MEMORY_TEXT_PAGE_SIZE)));
    const kbId = args.knowledgeBaseId
      ? (args.knowledgeBaseId as Id<"knowledgeBases">)
      : undefined;
    const indexName = args.index === "title"
      ? "search_title"
      : args.index === "recallText"
        ? "search_recall_text"
        : "search_content";
    const field = args.index === "title" ? "title" : args.index === "recallText" ? "recallText" : "content";
    try {
      const page = await ctx.db
        .query("crystalMemories")
        .withSearchIndex(indexName, (q) => {
          const scoped = q.search(field, query).eq("userId", args.userId).eq("archived", false);
          return scoped.eq("knowledgeBaseId", kbId);
        })
        .paginate({ numItems: pageSize, cursor: args.cursor ?? null });
      return {
        ids: page.page.map((doc) => String(doc._id)),
        continueCursor: page.continueCursor,
        isDone: page.isDone,
      };
    } catch (error) {
      if (args.index === "recallText" && String((error as { message?: string })?.message ?? error).includes("split")) {
        return { ids: [] as string[], continueCursor: "", isDone: true };
      }
      throw error;
    }
  },
});

/**
 * The first window of all three text indexes in one query, for a private server: three queries cost three module loads
 * and three commits. It reads up to 300 memories in one transaction, so hosted accounts with large ones keep one query
 * per index, and `collectFilteredMemoryTextHits` falls back to those when this one fails.
 */
export const searchMemoryTextWindows = internalQuery({
  args: {
    userId: v.string(),
    query: v.string(),
    contentLimit: v.number(),
    auxiliaryLimit: v.number(),
    knowledgeBaseId: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<string[]> => {
    const query = withBothNumberForms(args.query);
    const kbId = args.knowledgeBaseId as Id<"knowledgeBases"> | undefined;
    const ids = (docs: Array<{ _id: string }>) => docs.map((doc) => String(doc._id));
    const memories = () => ctx.db.query("crystalMemories");
    const [title, content, recallText] = await Promise.all([
      memories().withSearchIndex("search_title", (q) =>
        q.search("title", query).eq("userId", args.userId).eq("archived", false).eq("knowledgeBaseId", kbId))
        .take(args.auxiliaryLimit),
      memories().withSearchIndex("search_content", (q) =>
        q.search("content", query).eq("userId", args.userId).eq("archived", false).eq("knowledgeBaseId", kbId))
        .take(args.contentLimit),
      memories().withSearchIndex("search_recall_text", (q) =>
        q.search("recallText", query).eq("userId", args.userId).eq("archived", false).eq("knowledgeBaseId", kbId))
        .take(args.auxiliaryLimit),
    ]);
    return [...new Set([...ids(title), ...ids(content), ...ids(recallText)])];
  },
});
