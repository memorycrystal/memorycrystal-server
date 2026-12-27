// evalStats query module
import { stableUserId } from "./auth";
import { action, internalAction, internalMutation, internalQuery, query } from "../_generated/server";
import { internal } from "../_generated/api";
import { v } from "convex/values";
import { computeDashboardTotalsFromSource, type DashboardTotalsSnapshot } from "./dashboardTotals";
import { canPerformWriteActions, normalizeRoles } from "./permissions";

const STATS_CACHE_TTL_MS = 60 * 60 * 1000; // 1 hour

const DAY_MS = 24 * 60 * 60 * 1000;
const TREND_DAYS = 14;
const CAPTURE_TREND_MIN_DAYS = 1;
const CAPTURE_TREND_MAX_DAYS = 180;

// Safe limit for public queries that load full docs with inline embeddings.
// Production memory documents are commonly ~30KB, so 200 docs keeps live
// dashboard samples below Convex's read limit.
const SAFE_QUERY_LIMIT = 200;
const SAFE_CAPTURE_TREND_LIMIT = 300;
const SAFE_RECALL_TREND_EVENT_LIMIT = 20000;
const SAFE_RECALL_SUMMARY_EVENT_LIMIT = 1000;
const SAFE_RECALL_SUMMARY_AUDIT_ACTION_LIMIT = 1000;
const SAFE_RECALL_SUMMARY_MEMORY_LOOKUP_LIMIT = 50;
const SAFE_LIVE_HEALTH_MEMORY_SCAN = 200;
const RECALL_SUMMARY_ROLLUP_PAGE_SIZE = 1000;
const RECALL_TREND_AUDIT_ACTIONS = ["search_messages", "recent_messages"] as const;
const RECALL_SUMMARY_DAYS = CAPTURE_TREND_MAX_DAYS;
// In-tick page size for iterating all user profiles (listUserIdsPage clamps to 500).
const USER_IDS_PAGE_SIZE = 200;
// Rotation cursor name for the weekly drift check (crystalJobCursors).
const DRIFT_CHECK_JOB_NAME = "stats-drift-check";
type TrendDayMap = Record<string, number>;
type LtmExtractionStatus =
  | "attempted"
  | "inserted"
  | "deduped"
  | "skipped_low_signal"
  | "skipped_no_durable_memory"
  | "skipped_blocked_content"
  | "skipped_rate_limited"
  | "skipped_cap"
  | "error";

type LtmExtractionRun = {
  createdAt: number;
  status: LtmExtractionStatus | string;
  phase?: string;
  reason?: string;
  errorName?: string;
  errorMessage?: string;
  threatId?: string;
  windowKey?: string;
  messageCount: number;
  scanned: number;
  windows: number;
  inserted: number;
  deduped: number;
  skipped: number;
  errors: number;
};

type DashboardTotalsForStats = {
  activeMemories: number;
  totalStrength: number;
  activeRecallCount?: number;
  activeRecalledMemories?: number;
  activeMemoriesByStore: {
    sensory: number;
    episodic: number;
    semantic: number;
    procedural: number;
    prospective: number;
  };
};

function clampLimit(value?: number, fallback = 10): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(1, Math.min(20, Math.trunc(value)));
}

function toDateKey(timestamp: number): string {
  const date = new Date(timestamp);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, "0");
  const day = String(date.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

function buildRecentDayKeys(days = TREND_DAYS): string[] {
  const now = Date.now();
  const keys: string[] = [];
  for (let i = days - 1; i >= 0; i -= 1) {
    const date = new Date(now - i * DAY_MS);
    keys.push(toDateKey(date.getTime()));
  }
  return keys;
}

function clampTrendDays(value?: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return TREND_DAYS;
  return Math.max(CAPTURE_TREND_MIN_DAYS, Math.min(CAPTURE_TREND_MAX_DAYS, Math.trunc(value)));
}

function parseTelemetryPayload(value: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" ? parsed as Record<string, unknown> : {};
  } catch {
    return {};
  }
}

type TrackedRecallSummaryOptions = {
  eventLimit?: number;
  auditActionLimit?: number;
  memoryLookupLimit?: number;
};

type TrackedRecallSummary = {
  trackedRecallEvents: number;
  recalledMemoryCount: number;
  memoryRecallEvents: number;
  memoryRecallEventsCapped: boolean;
  activeMemoryRecallEvents: number;
  retrievalEventCount: number;
  retrievalEventCountCapped: boolean;
  recalledMemoryLookupCount: number;
  recalledMemoryLookupCapped: boolean;
  recallTelemetryCapped: boolean;
  recallTelemetrySampleLimit: number;
  recallTelemetryExact: boolean;
  recallTelemetryNeedsRefresh: boolean;
  recallTelemetryComputedAt: number | null;
  recallTelemetryAgeMinutes: number | null;
  isRecallTelemetryStale: boolean;
};

async function getTrackedRecallSummary(ctx: any, userId: string, startMs: number, options: TrackedRecallSummaryOptions = {}): Promise<{
  trackedRecallEvents: number;
  recalledMemoryCount: number;
  memoryRecallEvents: number;
  memoryRecallEventsCapped: boolean;
  activeMemoryRecallEvents: number;
  retrievalEventCount: number;
  retrievalEventCountCapped: boolean;
  recalledMemoryLookupCount: number;
  recalledMemoryLookupCapped: boolean;
  recallTelemetryCapped: boolean;
  recallTelemetrySampleLimit: number;
  recallTelemetryExact: boolean;
  recallTelemetryNeedsRefresh: boolean;
  recallTelemetryComputedAt: number | null;
  recallTelemetryAgeMinutes: number | null;
  isRecallTelemetryStale: boolean;
}> {
  const eventLimit = Math.max(
    1,
    Math.min(SAFE_RECALL_TREND_EVENT_LIMIT, Math.trunc(options.eventLimit ?? SAFE_RECALL_SUMMARY_EVENT_LIMIT)),
  );
  const auditActionLimit = Math.max(
    1,
    Math.min(SAFE_RECALL_TREND_EVENT_LIMIT, Math.trunc(options.auditActionLimit ?? SAFE_RECALL_SUMMARY_AUDIT_ACTION_LIMIT)),
  );

  // The retired Organic activity log is no longer a recall source. Retained
  // recall telemetry comes from the audit log and dashboard aggregates below.

  let retrievalEventCount = 0;
  let retrievalEventCountCapped = false;
  for (const action of RECALL_TREND_AUDIT_ACTIONS) {
    const rows = await ctx.db
      .query("crystalAuditLog")
      .withIndex("by_user_action_time", (q: any) =>
        q.eq("userId", userId).eq("action", action).gte("ts", startMs)
      )
      .order("desc")
      .take(auditActionLimit);
    retrievalEventCount += rows.length;
    if (rows.length >= auditActionLimit) retrievalEventCountCapped = true;
  }

  return {
    trackedRecallEvents: 0,
    recalledMemoryCount: 0,
    memoryRecallEvents: 0,
    memoryRecallEventsCapped: false,
    activeMemoryRecallEvents: 0,
    retrievalEventCount,
    recalledMemoryLookupCount: 0,
    recalledMemoryLookupCapped: false,
    retrievalEventCountCapped,
    recallTelemetryCapped: retrievalEventCountCapped,
    recallTelemetrySampleLimit: Math.max(eventLimit, auditActionLimit),
    recallTelemetryExact: false,
    recallTelemetryNeedsRefresh: false,
    recallTelemetryComputedAt: null,
    recallTelemetryAgeMinutes: null,
    isRecallTelemetryStale: true,
  };
}

function cachedExactRecallSummary(cached: any, now: number): TrackedRecallSummary | null {
  const computedAt = Number(cached?.recallSummaryComputedAt ?? 0) || 0;
  if (computedAt <= 0) return null;

  const ageMinutes = Math.max(0, Math.round((now - computedAt) / 60000));
  const memoryRecallEvents = Math.max(0, Number(cached?.recentMemoryRecallEvents ?? 0) || 0);
  const activeMemoryRecallEvents = Math.max(
    0,
    Number(cached?.recentActiveMemoryRecallEvents ?? cached?.recentMemoryRecallEvents ?? 0) || 0,
  );
  const retrievalEventCount = Math.max(0, Number(cached?.recentRetrievalEventCount ?? 0) || 0);
  const isStale = now - computedAt > STATS_CACHE_TTL_MS;

  return {
    trackedRecallEvents: memoryRecallEvents,
    recalledMemoryCount: 0,
    memoryRecallEvents,
    memoryRecallEventsCapped: false,
    activeMemoryRecallEvents,
    retrievalEventCount,
    retrievalEventCountCapped: false,
    recalledMemoryLookupCount: 0,
    recalledMemoryLookupCapped: false,
    recallTelemetryCapped: false,
    recallTelemetrySampleLimit: 0,
    recallTelemetryExact: true,
    recallTelemetryNeedsRefresh: isStale,
    recallTelemetryComputedAt: computedAt,
    recallTelemetryAgeMinutes: ageMinutes,
    isRecallTelemetryStale: isStale,
  };
}

function computeNeverRecalledPercent(neverRecalledCount: number, totalMemories: number, recalledMemoryCount: number): number {
  if (totalMemories <= 0) return 0;
  const percent = Math.round((neverRecalledCount / totalMemories) * 10000) / 100;
  if (recalledMemoryCount > 0 && neverRecalledCount > 0 && percent >= 100) return 99.99;
  return percent;
}

function hasRecallAggregate(totals: any): totals is {
  activeRecallCount: number;
  activeRecalledMemories: number;
} {
  return typeof totals?.activeRecallCount === "number" && typeof totals?.activeRecalledMemories === "number";
}

async function hasTelemetryDiagnosticsAccess(ctx: any): Promise<boolean> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) return false;
  const viewerId = stableUserId(identity.subject);
  const profiles = await ctx.db
    .query("crystalUserProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", viewerId))
    .collect();
  const latestProfile = profiles.sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
  return canPerformWriteActions(normalizeRoles((latestProfile as any)?.roles));
}

function buildRecallCoverageStats(args: {
  totalMemories: number;
  recalledMemoryCount: number;
  trackedRecallEvents: number;
  source?: "aggregate" | "event" | "legacy" | "merged";
}): {
  recalledMemoryCount: number;
  trackedRecallEvents: number;
  neverRecalledCount: number;
  neverRecalledPercent: number;
  avgRecallsPerMemory: number;
  recallMetricSource: "aggregate" | "event" | "legacy" | "merged";
} {
  const totalMemories = Math.max(0, args.totalMemories);
  const eventRecalledMemoryCount = Math.max(0, args.recalledMemoryCount);
  const trackedRecallEvents = Math.max(0, args.trackedRecallEvents);
  const recalledMemoryCount = Math.min(totalMemories, eventRecalledMemoryCount);
  const neverRecalledCount = Math.max(0, totalMemories - recalledMemoryCount);

  return {
    recalledMemoryCount,
    trackedRecallEvents,
    neverRecalledCount,
    neverRecalledPercent: computeNeverRecalledPercent(neverRecalledCount, totalMemories, recalledMemoryCount),
    avgRecallsPerMemory: totalMemories > 0 ? trackedRecallEvents / totalMemories : 0,
    recallMetricSource: args.source ?? "aggregate",
  };
}

export const getMemoryHealthStats = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const now = Date.now();

    // Pull from dashboardTotals for fast aggregate counts (always fresh)
    const totals = await ctx.db
      .query("crystalDashboardTotals")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    const cachedRow = await ctx.db
      .query("crystalStatsCache")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();

    // The cache-refresh cron was retired. Never freeze health at an old sample.
    const cached = cachedRow && now - cachedRow.computedAt <= STATS_CACHE_TTL_MS ? cachedRow : null;

    const cacheTotalMemories = cached
      ? Math.max(0, cached.totalMemories > 0 ? cached.totalMemories : cached.scannedSample)
      : 0;
    const totalMemories = totals?.activeMemories ?? cacheTotalMemories;
    const recallAggregate = hasRecallAggregate(totals) ? totals : null;
    const aggregateTrackedRecallEvents = recallAggregate?.activeRecallCount;
    const aggregateRecalledMemoryCount = recallAggregate?.activeRecalledMemories;
    const byStore = {
      sensory: totals?.activeMemoriesByStore?.sensory ?? 0,
      episodic: totals?.activeMemoriesByStore?.episodic ?? 0,
      semantic: totals?.activeMemoriesByStore?.semantic ?? 0,
      procedural: totals?.activeMemoriesByStore?.procedural ?? 0,
      prospective: totals?.activeMemoriesByStore?.prospective ?? 0,
    };
    const recallSummary = cachedExactRecallSummary(cached, now) ?? await getTrackedRecallSummary(
      ctx,
      userId,
      now - RECALL_SUMMARY_DAYS * DAY_MS,
      {
        eventLimit: SAFE_RECALL_SUMMARY_EVENT_LIMIT,
        auditActionLimit: SAFE_RECALL_SUMMARY_AUDIT_ACTION_LIMIT,
        memoryLookupLimit: cached || totals ? SAFE_RECALL_SUMMARY_MEMORY_LOOKUP_LIMIT : 0,
      },
    );

    if (cached && (totals || totalMemories > 0)) {
      // Serve from cache whether fresh or stale — stale is still better than a 8MB scan crash
      const cacheAgeMinutes = Math.round((now - cached.computedAt) / 60000);
      const statsSource = cached.scannedSample === 0
        ? "aggregate"
        : cached.scannedSample < totalMemories
          ? "sample"
          : "full_scan";
      const trackedRecallEvents = aggregateTrackedRecallEvents ?? cached.totalAccessCount ?? 0;
      const recalledMemoryCount = aggregateRecalledMemoryCount ??
        Math.max(0, totalMemories - (cached.neverRecalledCount ?? 0));
      const recallCoverage = buildRecallCoverageStats({
        totalMemories,
        recalledMemoryCount,
        trackedRecallEvents,
        source: aggregateTrackedRecallEvents !== undefined ? "aggregate" : "legacy",
      });
      return {
        totalMemories,
        staleCount30d: cached.staleCount30d,
        staleCount60d: cached.staleCount60d,
        staleCount90d: cached.staleCount90d,
        neverRecalledCount: recallCoverage.neverRecalledCount,
        neverRecalledPercent: recallCoverage.neverRecalledPercent,
        recalledMemoryCount: recallCoverage.recalledMemoryCount,
        memoryRecallEvents: recallSummary.memoryRecallEvents,
        memoryRecallEventsCapped: recallSummary.memoryRecallEventsCapped,
        activeMemoryRecallEvents: recallSummary.activeMemoryRecallEvents,
        retrievalEventCount: recallSummary.retrievalEventCount,
        retrievalEventCountCapped: recallSummary.retrievalEventCountCapped,
        recalledMemoryLookupCount: recallSummary.recalledMemoryLookupCount,
        recalledMemoryLookupCapped: recallSummary.recalledMemoryLookupCapped,
        recallTelemetryCapped: recallSummary.recallTelemetryCapped,
        recallTelemetrySampleLimit: recallSummary.recallTelemetrySampleLimit,
        recallTelemetryExact: recallSummary.recallTelemetryExact,
        recallTelemetryNeedsRefresh: recallSummary.recallTelemetryNeedsRefresh,
        recallTelemetryComputedAt: recallSummary.recallTelemetryComputedAt,
        recallTelemetryAgeMinutes: recallSummary.recallTelemetryAgeMinutes,
        isRecallTelemetryStale: recallSummary.isRecallTelemetryStale,
        recallMetricSource: recallCoverage.recallMetricSource,
        avgStrength: cached.avgStrength,
        totalAccessCount: trackedRecallEvents,
        trackedRecallEvents,
        recallTelemetryDays: RECALL_SUMMARY_DAYS,
        avgRecallsPerMemory: recallCoverage.avgRecallsPerMemory,
        byStore,
        scannedSample: cached.scannedSample,
        statsSource,
        fromCache: true,
        cacheAge: cacheAgeMinutes,
        isCacheStale: now - cached.computedAt > STATS_CACHE_TTL_MS,
        isPartialScan: statsSource === "sample",
      };
    }

    // No cache yet — scan a small safe window to avoid Convex's read limit.
    // Embeddings are still stored inline on crystalMemories, so even live
    // fallback reads must stay conservative until the cache/aggregate warms.
    const stale30Cutoff = now - 30 * DAY_MS;
    const stale60Cutoff = now - 60 * DAY_MS;
    const stale90Cutoff = now - 90 * DAY_MS;

    const memories = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .take(SAFE_LIVE_HEALTH_MEMORY_SCAN);

    let totalStrength = 0;
    let staleCount30d = 0;
    let staleCount60d = 0;
    let staleCount90d = 0;
    let totalAccessCount = 0;
    let recalledMemoryCount = 0;

    for (const memory of memories) {
      if (memory.lastAccessedAt <= stale30Cutoff) staleCount30d += 1;
      if (memory.lastAccessedAt <= stale60Cutoff) staleCount60d += 1;
      if (memory.lastAccessedAt <= stale90Cutoff) staleCount90d += 1;
      totalStrength += memory.strength;
      totalAccessCount += memory.accessCount;
      if (memory.accessCount > 0) recalledMemoryCount += 1;
    }

    const scanned = memories.length;
    const effectiveTotalMemories = totalMemories > 0 ? totalMemories : scanned;
    const scale = scanned > 0 && effectiveTotalMemories > scanned ? effectiveTotalMemories / scanned : 1;

    const avgStrength = scanned > 0 ? totalStrength / scanned : 0;
    const recallCoverage = buildRecallCoverageStats({
      totalMemories: effectiveTotalMemories,
      recalledMemoryCount: aggregateRecalledMemoryCount ?? Math.round(recalledMemoryCount * scale),
      trackedRecallEvents: aggregateTrackedRecallEvents ?? Math.round(totalAccessCount * scale),
      source: aggregateTrackedRecallEvents !== undefined ? "aggregate" : "legacy",
    });

    return {
      totalMemories: effectiveTotalMemories,
      staleCount30d: Math.round(staleCount30d * scale),
      staleCount60d: Math.round(staleCount60d * scale),
      staleCount90d: Math.round(staleCount90d * scale),
      neverRecalledCount: recallCoverage.neverRecalledCount,
      neverRecalledPercent: recallCoverage.neverRecalledPercent,
      recalledMemoryCount: recallCoverage.recalledMemoryCount,
      memoryRecallEvents: recallSummary.memoryRecallEvents,
      memoryRecallEventsCapped: recallSummary.memoryRecallEventsCapped,
      activeMemoryRecallEvents: recallSummary.activeMemoryRecallEvents,
      retrievalEventCount: recallSummary.retrievalEventCount,
      retrievalEventCountCapped: recallSummary.retrievalEventCountCapped,
      recalledMemoryLookupCount: recallSummary.recalledMemoryLookupCount,
      recalledMemoryLookupCapped: recallSummary.recalledMemoryLookupCapped,
      recallTelemetryCapped: recallSummary.recallTelemetryCapped,
      recallTelemetrySampleLimit: recallSummary.recallTelemetrySampleLimit,
      recallTelemetryExact: recallSummary.recallTelemetryExact,
      recallTelemetryNeedsRefresh: recallSummary.recallTelemetryNeedsRefresh,
      recallTelemetryComputedAt: recallSummary.recallTelemetryComputedAt,
      recallTelemetryAgeMinutes: recallSummary.recallTelemetryAgeMinutes,
      isRecallTelemetryStale: recallSummary.isRecallTelemetryStale,
      recallMetricSource: recallCoverage.recallMetricSource,
      avgStrength,
      totalAccessCount: aggregateTrackedRecallEvents ?? Math.round(totalAccessCount * scale),
      trackedRecallEvents: recallCoverage.trackedRecallEvents,
      recallTelemetryDays: RECALL_SUMMARY_DAYS,
      avgRecallsPerMemory: recallCoverage.avgRecallsPerMemory,
      byStore,
      scannedSample: scanned,
      statsSource: scanned < totalMemories ? "sample" : "full_scan",
      fromCache: false,
      cacheAge: null,
      isCacheStale: false,
      isPartialScan: scanned < totalMemories,
    };
  },
});

// Pre-warms the stats cache from bounded aggregate inputs.
export const writeCachedStats = internalMutation({
  args: {
    userId: v.string(),
    staleCount30d: v.number(),
    staleCount60d: v.number(),
    staleCount90d: v.number(),
    neverRecalledCount: v.number(),
    neverRecalledPercent: v.number(),
    avgStrength: v.number(),
    totalAccessCount: v.number(),
    avgRecallsPerMemory: v.number(),
    scannedSample: v.number(),
    totalMemories: v.number(),
    byStore: v.object({
      sensory: v.number(),
      episodic: v.number(),
      semantic: v.number(),
      procedural: v.number(),
      prospective: v.number(),
    }),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("crystalStatsCache")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();

    const payload = { ...args, computedAt: Date.now() };

    if (existing) {
      await ctx.db.patch(existing._id, payload);
    } else {
      await ctx.db.insert("crystalStatsCache", payload);
    }
  },
});

export const writeRecallSummaryCache = internalMutation({
  args: {
    userId: v.string(),
    computedAt: v.number(),
    windowStartMs: v.number(),
    windowDays: v.number(),
    memoryRecallEvents: v.number(),
    activeMemoryRecallEvents: v.number(),
    retrievalEventCount: v.number(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("crystalStatsCache")
      .withIndex("by_user", (q) => q.eq("userId", args.userId))
      .first();

    const payload = {
      recallSummaryComputedAt: args.computedAt,
      recallSummaryWindowStartMs: args.windowStartMs,
      recallSummaryWindowDays: args.windowDays,
      recentMemoryRecallEvents: args.memoryRecallEvents,
      recentActiveMemoryRecallEvents: args.activeMemoryRecallEvents,
      recentRetrievalEventCount: args.retrievalEventCount,
    };

    if (existing) {
      await ctx.db.patch(existing._id, payload);
    } else {
      await ctx.db.insert("crystalStatsCache", {
        userId: args.userId,
        computedAt: args.computedAt,
        totalMemories: 0,
        staleCount30d: 0,
        staleCount60d: 0,
        staleCount90d: 0,
        neverRecalledCount: 0,
        neverRecalledPercent: 0,
        avgStrength: 0,
        totalAccessCount: 0,
        avgRecallsPerMemory: 0,
        scannedSample: 0,
        byStore: { sensory: 0, episodic: 0, semantic: 0, procedural: 0, prospective: 0 },
        ...payload,
      });
    }
  },
});

export const scanRecallSummaryActivityPage = internalQuery({
  args: {
    userId: v.string(),
    startMs: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.number(),
  },
  handler: async () => ({ count: 0, continueCursor: "", isDone: true }),
});

export const scanRecallSummaryAuditPage = internalQuery({
  args: {
    userId: v.string(),
    action: v.union(v.literal("search_messages"), v.literal("recent_messages")),
    startMs: v.number(),
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.number(),
  },
  handler: async (ctx, { userId, action, startMs, cursor, limit }) => {
    const safe = Math.max(1, Math.min(RECALL_SUMMARY_ROLLUP_PAGE_SIZE, Math.trunc(limit)));
    const result = await ctx.db
      .query("crystalAuditLog")
      .withIndex("by_user_action_time", (q) =>
        q.eq("userId", userId).eq("action", action).gte("ts", startMs)
      )
      .paginate({ numItems: safe, cursor: cursor ?? null });

    return {
      count: result.page.length,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

async function countRecallActivityRows(ctx: any, args: { userId: string; startMs: number }): Promise<number> {
  let total = 0;
  let cursor: string | null = null;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await ctx.runQuery(internal.crystal.evalStats.scanRecallSummaryActivityPage, {
      userId: args.userId,
      startMs: args.startMs,
      cursor,
      limit: RECALL_SUMMARY_ROLLUP_PAGE_SIZE,
    }) as { count: number; continueCursor: string; isDone: boolean };
    total += page.count;
    if (page.isDone) return total;
    cursor = page.continueCursor;
  }
}

async function countRecallAuditRows(ctx: any, args: {
  userId: string;
  action: (typeof RECALL_TREND_AUDIT_ACTIONS)[number];
  startMs: number;
}): Promise<number> {
  let total = 0;
  let cursor: string | null = null;

  // eslint-disable-next-line no-constant-condition
  while (true) {
    const page = await ctx.runQuery(internal.crystal.evalStats.scanRecallSummaryAuditPage, {
      userId: args.userId,
      action: args.action,
      startMs: args.startMs,
      cursor,
      limit: RECALL_SUMMARY_ROLLUP_PAGE_SIZE,
    }) as { count: number; continueCursor: string; isDone: boolean };
    total += page.count;
    if (page.isDone) return total;
    cursor = page.continueCursor;
  }
}

async function refreshRecallSummaryCacheForUser(ctx: any, userId: string): Promise<{
  userId: string;
  computedAt: number;
  windowStartMs: number;
  windowDays: number;
  memoryRecallEvents: number;
  retrievalEventCount: number;
}> {
  const computedAt = Date.now();
  const windowStartMs = computedAt - RECALL_SUMMARY_DAYS * DAY_MS;
  const memoryRecallEvents = await countRecallActivityRows(ctx, { userId, startMs: windowStartMs });
  let retrievalEventCount = 0;

  for (const actionName of RECALL_TREND_AUDIT_ACTIONS) {
    retrievalEventCount += await countRecallAuditRows(ctx, {
      userId,
      action: actionName,
      startMs: windowStartMs,
    });
  }

  await ctx.runMutation(internal.crystal.evalStats.writeRecallSummaryCache, {
    userId,
    computedAt,
    windowStartMs,
    windowDays: RECALL_SUMMARY_DAYS,
    memoryRecallEvents,
    // These events are counted at recall time. Avoid reading large memory docs
    // solely to re-filter historical rows by current archived state.
    activeMemoryRecallEvents: memoryRecallEvents,
    retrievalEventCount,
  });

  return {
    userId,
    computedAt,
    windowStartMs,
    windowDays: RECALL_SUMMARY_DAYS,
    memoryRecallEvents,
    retrievalEventCount,
  };
}

export const refreshMyRecallSummaryCache = action({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    return refreshRecallSummaryCacheForUser(ctx, stableUserId(identity.subject));
  },
});

export const refreshRecallSummaryCache = internalAction({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    return refreshRecallSummaryCacheForUser(ctx, userId);
  },
});

export const refreshRecallSummaryCacheForAllUsers = action({
  args: {},
  handler: async (ctx) => {
    // In-tick pagination over the user-profiles table: this daily cache refresh
    // is freshness-dependent (every user must be visited every tick), so we keep
    // full per-tick coverage and only bound memory — the same rows are read, in
    // pages instead of one .collect().
    let userCount = 0;
    let refreshed = 0;
    let failed = 0;
    let cursor: string | undefined;
    let isDone = false;

    while (!isDone) {
      const page = (await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, {
        cursor,
        numItems: USER_IDS_PAGE_SIZE,
      })) as { userIds: string[]; continueCursor: string; isDone: boolean };

      for (const userId of page.userIds) {
        userCount += 1;
        try {
          await refreshRecallSummaryCacheForUser(ctx, userId);
          refreshed += 1;
        } catch {
          failed += 1;
        }
      }

      isDone = page.isDone;
      cursor = page.continueCursor;
    }

    return { userCount, refreshed, failed };
  },
});

// M7.5 — Full paginated scan for a single user. Used only when the aggregate is missing
// (legacy backfill) or when forceRebuild is true (drift-check repair path).
// Under normal operation the daily cron reads the aggregate instead (see refreshStatsCacheForAllUsers).
export const refreshStatsCache = internalAction({
  args: { userId: v.string(), forceRebuild: v.optional(v.boolean()) },
  handler: async (ctx, { userId, forceRebuild }) => {
    // M7.5: skip the expensive scan when the aggregate exists and a rebuild is not forced.
    let aggregate = (await ctx.runQuery(internal.crystal.evalStats.getDashboardTotalsForUser, { userId })) as DashboardTotalsForStats | null;

    if (aggregate && !forceRebuild && hasRecallAggregate(aggregate)) {
      // Write a lightweight cache row derived from the aggregate — no memory scan needed.
      const totalMemories = aggregate.activeMemories ?? 0;
      const byStore = {
        sensory: aggregate.activeMemoriesByStore?.sensory ?? 0,
        episodic: aggregate.activeMemoriesByStore?.episodic ?? 0,
        semantic: aggregate.activeMemoriesByStore?.semantic ?? 0,
        procedural: aggregate.activeMemoriesByStore?.procedural ?? 0,
        prospective: aggregate.activeMemoriesByStore?.prospective ?? 0,
      };
      const totalAccessCount = aggregate.activeRecallCount ?? 0;
      const recalledMemoryCount = Math.min(totalMemories, aggregate.activeRecalledMemories ?? 0);
      const neverRecalledCount = Math.max(0, totalMemories - recalledMemoryCount);
      await ctx.runMutation(internal.crystal.evalStats.writeCachedStats, {
        userId,
        totalMemories,
        staleCount30d: 0,
        staleCount60d: 0,
        staleCount90d: 0,
        neverRecalledCount,
        neverRecalledPercent: computeNeverRecalledPercent(neverRecalledCount, totalMemories, recalledMemoryCount),
        avgStrength: totalMemories > 0 ? (aggregate.totalStrength ?? 0) / totalMemories : 0,
        totalAccessCount,
        avgRecallsPerMemory: totalMemories > 0 ? totalAccessCount / totalMemories : 0,
        scannedSample: 0,
        byStore,
      });
      return;
    }

    // Full paginated scan path: aggregate missing (legacy user) or forceRebuild requested.
    // Seed/repair dashboardTotals first so telemetry and other dashboard callers do
    // not see authoritative-looking zero counts while waiting for the next cron.
    aggregate = (await ctx.runAction(
      (internal as any).crystal.dashboardTotals.backfillDashboardTotalsForUser,
      { userId },
    )) as DashboardTotalsForStats;

    const DAY_MS_LOCAL = 24 * 60 * 60 * 1000;
    const now = Date.now();
    const stale30Cutoff = now - 30 * DAY_MS_LOCAL;
    const stale60Cutoff = now - 60 * DAY_MS_LOCAL;
    const stale90Cutoff = now - 90 * DAY_MS_LOCAL;

    const totalMemories = aggregate.activeMemories ?? 0;
    const byStore = {
      sensory: aggregate.activeMemoriesByStore?.sensory ?? 0,
      episodic: aggregate.activeMemoriesByStore?.episodic ?? 0,
      semantic: aggregate.activeMemoriesByStore?.semantic ?? 0,
      procedural: aggregate.activeMemoriesByStore?.procedural ?? 0,
      prospective: aggregate.activeMemoriesByStore?.prospective ?? 0,
    };

    // Paginate through ALL memories in 100-doc pages.
    // Each page stays under 8MB (100 × ~12KB = ~1.2MB).
    type MemoryPageDoc = {
      createdAt: number;
      lastAccessedAt: number;
      accessCount: number;
      strength: number;
    };

    const PAGE_SIZE = 100;
    let totalStrength = 0;
    let staleCount30d = 0;
    let staleCount60d = 0;
    let staleCount90d = 0;
    let neverRecalledCount = 0;
    let totalAccessCount = 0;
    let scanned = 0;
    let cursor: string | null = null;

    // eslint-disable-next-line no-constant-condition
    while (true) {
      const result = (await ctx.runQuery(internal.crystal.evalStats.scanMemoriesPageForUser, {
        userId,
        cursor,
        limit: PAGE_SIZE,
      })) as { page: MemoryPageDoc[]; continueCursor: string; isDone: boolean };

      for (const memory of result.page) {
        if (memory.lastAccessedAt <= stale30Cutoff) staleCount30d += 1;
        if (memory.lastAccessedAt <= stale60Cutoff) staleCount60d += 1;
        if (memory.lastAccessedAt <= stale90Cutoff) staleCount90d += 1;
        if (memory.accessCount === 0) neverRecalledCount += 1;
        totalStrength += memory.strength;
        totalAccessCount += memory.accessCount;
      }

      scanned += result.page.length;

      if (result.isDone) break;
      cursor = result.continueCursor;
    }

    await ctx.runMutation(internal.crystal.evalStats.writeCachedStats, {
      userId,
      totalMemories,
      staleCount30d,
      staleCount60d,
      staleCount90d,
      neverRecalledCount,
      neverRecalledPercent: scanned > 0 ? Math.round((neverRecalledCount / scanned) * 100) : 0,
      avgStrength: scanned > 0 ? totalStrength / scanned : 0,
      totalAccessCount,
      avgRecallsPerMemory: scanned > 0 ? totalAccessCount / scanned : 0,
      scannedSample: scanned,
      byStore,
    });
  },
});

// Internal query: scan a page of memories without embeddings being the bottleneck.
// Convex loads full docs (embeddings included) so we page through in chunks from the action.
export const scanMemoriesForUser = internalQuery({
  args: { userId: v.string(), limit: v.number() },
  handler: async (ctx, { userId, limit }) => {
    // Clamp to 500 per call — 500 × ~12KB = ~6MB, safely under the 8MB read limit
    const safe = Math.min(limit, 500);
    return ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .take(safe);
  },
});

// Paginated variant using Convex's opaque paginate cursor.
// Page size is kept small (100 docs) because each memory doc includes inline
// embeddings (~12KB each); 100 × 12KB ≈ 1.2MB per page.
export const scanMemoriesPageForUser = internalQuery({
  args: {
    userId: v.string(),
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.number(),
  },
  handler: async (ctx, { userId, cursor, limit }) => {
    const safe = Math.min(limit, 100);
    const result = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .paginate({ numItems: safe, cursor: cursor ?? null });
    return {
      page: result.page.map((doc) => ({
        createdAt: doc.createdAt,
        lastAccessedAt: doc.lastAccessedAt,
        accessCount: doc.accessCount,
        strength: doc.strength,
      })),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

// M7.5 — Daily cron: refresh stats cache for all users from the aggregate.
// Old behavior: O(N users × M memories) paginated scan — dominant bandwidth cost (~15-20 GB/day).
// New behavior: O(N users) aggregate reads from crystalDashboardTotals — ~1 small row per user.
// Legacy users without an aggregate row fall back to computeDashboardTotalsFromSource via
// refreshStatsCache (forceRebuild path), which backfills the aggregate on first hit.
export const refreshStatsCacheForAllUsers = action({
  args: {},
  handler: async (ctx) => {
    // M7.5 bandwidth measurement: record entry so we can compare function_call_metrics before/after.
    await ctx.runMutation(internal.crystal.evalStats.recordRefreshStatsCacheEntry, {});

    // In-tick pagination over the user-profiles table: this daily cache refresh
    // is freshness-dependent (every user must be visited every tick), so we keep
    // full per-tick coverage and only bound memory — the same rows are read, in
    // pages instead of one .collect().
    let userCount = 0;
    let aggregateHits = 0;
    let fallbackScans = 0;
    let pageCursor: string | undefined;
    let pagesDone = false;

    while (!pagesDone) {
      const page = (await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, {
        cursor: pageCursor,
        numItems: USER_IDS_PAGE_SIZE,
      })) as { userIds: string[]; continueCursor: string; isDone: boolean };
      pagesDone = page.isDone;
      pageCursor = page.continueCursor;

      for (const userId of page.userIds) {
        userCount += 1;
        try {
          // Read the aggregate — one small row per user instead of paginating all memories.
          const aggregate = (await ctx.runQuery(internal.crystal.evalStats.getDashboardTotalsForUser, { userId })) as {
            activeMemories: number;
            totalStrength: number;
            activeRecallCount?: number;
            activeRecalledMemories?: number;
            activeMemoriesByStore: { sensory: number; episodic: number; semantic: number; procedural: number; prospective: number };
          } | null;

          if (aggregate && hasRecallAggregate(aggregate)) {
            // Fast path: derive stats cache from aggregate — no memory scan.
            aggregateHits += 1;
            const totalMemories = aggregate.activeMemories ?? 0;
            const byStore = {
              sensory: aggregate.activeMemoriesByStore?.sensory ?? 0,
              episodic: aggregate.activeMemoriesByStore?.episodic ?? 0,
              semantic: aggregate.activeMemoriesByStore?.semantic ?? 0,
              procedural: aggregate.activeMemoriesByStore?.procedural ?? 0,
              prospective: aggregate.activeMemoriesByStore?.prospective ?? 0,
            };
            const totalAccessCount = aggregate.activeRecallCount ?? 0;
            const recalledMemoryCount = Math.min(totalMemories, aggregate.activeRecalledMemories ?? 0);
            const neverRecalledCount = Math.max(0, totalMemories - recalledMemoryCount);
            await ctx.runMutation(internal.crystal.evalStats.writeCachedStats, {
              userId,
              totalMemories,
              staleCount30d: 0,
              staleCount60d: 0,
              staleCount90d: 0,
              neverRecalledCount,
              neverRecalledPercent: computeNeverRecalledPercent(neverRecalledCount, totalMemories, recalledMemoryCount),
              avgStrength: totalMemories > 0 ? (aggregate.totalStrength ?? 0) / totalMemories : 0,
              totalAccessCount,
              avgRecallsPerMemory: totalMemories > 0 ? totalAccessCount / totalMemories : 0,
              scannedSample: 0,
              byStore,
            });
          } else {
            // Slow path: legacy user with no aggregate, or an aggregate row from
            // before recall totals were added.
            fallbackScans += 1;
            await ctx.runAction(internal.crystal.evalStats.refreshStatsCache, { userId, forceRebuild: true });
          }
        } catch {
          // Non-fatal: one user's failure does not block others.
        }
      }
    }

    return { userCount, aggregateHits, fallbackScans };
  },
});

// M7.5 — Weekly drift check: pick one user, run the full source-of-truth recompute, compare
// against the stored aggregate. Logs a warning and triggers a rebuild if divergence > 5%.
// Rotation: a persistent crystalJobCursors cursor ("stats-drift-check") advances one user per
// weekly tick, so the fleet is covered evenly regardless of user-count churn. This replaces
// the old `weekOfYear % userIds.length` index over a full listAllUserIds collect — the check
// itself is an idempotent verify-and-repair, so visit order/latency is behavior-preserving.
async function runStatsDriftCheckForUser(ctx: any, userId: string): Promise<any> {
  const stored = (await ctx.runQuery(internal.crystal.evalStats.getDashboardTotalsForUser, { userId })) as {
    activeMemories: number;
    totalStrength: number;
  } | null;

  if (!stored) {
    // No aggregate yet — trigger a full rebuild to seed it.
    await ctx.runAction(internal.crystal.evalStats.refreshStatsCache, { userId, forceRebuild: true });
    return { checked: true, userId, diverged: false, reason: "no_aggregate_backfilled" };
  }

  // Run the source-of-truth recompute via the internal action, which pages
  // source tables in separate queries (not one atomic snapshot).
  const recomputed = (await ctx.runAction(internal.crystal.evalStats.computeAndStoreSourceOfTruth, { userId })) as {
    activeMemories: number;
    totalStrength: number;
  };

  const storedActive = stored.activeMemories ?? 0;
  const recomputedActive = recomputed.activeMemories ?? 0;
  const storedStrength = stored.totalStrength ?? 0;
  const recomputedStrength = recomputed.totalStrength ?? 0;

  // Divergence threshold: >5% difference in activeMemories triggers a rebuild.
  const divergenceRatio =
    storedActive > 0
      ? Math.abs(storedActive - recomputedActive) / storedActive
      : recomputedActive > 0
        ? 1
        : 0;

  // Strength divergence: compare totalStrength against source-of-truth, normalised
  // by recomputedActive (max 1 slot) to keep the ratio on the same scale.
  const strengthDivergenceRatio =
    Math.abs(storedStrength - recomputedStrength) / Math.max(recomputedActive, 1);

  let triggerRebuild = false;
  let divergeReason: string | undefined;

  if (divergenceRatio > 0.05) {
    triggerRebuild = true;
    divergeReason = "activeMemories drift";
  } else if (strengthDivergenceRatio > 0.05) {
    triggerRebuild = true;
    divergeReason = "totalStrength drift";
  }

  if (triggerRebuild) {
    // Rebuild the full stats cache using the recomputed source-of-truth.
    await ctx.runAction(internal.crystal.evalStats.refreshStatsCache, { userId, forceRebuild: true });
  }

  const diverged = triggerRebuild;
  return {
    checked: true,
    userId,
    diverged,
    divergeReason,
    storedActive,
    recomputedActive,
    divergenceRatio: Math.round(divergenceRatio * 10000) / 100,
    storedStrength,
    recomputedStrength,
    strengthDivergenceRatio: Math.round(strengthDivergenceRatio * 10000) / 100,
  };
}

export const refreshStatsDriftCheck = internalAction({
  args: { userId: v.optional(v.string()) },
  handler: async (ctx, args): Promise<any> => {
    // Explicit single-user spot-check: never reads or advances the shared rotation cursor.
    if (args.userId) {
      return runStatsDriftCheckForUser(ctx, args.userId);
    }

    const cursor = (await ctx.runQuery(internal.crystal.jobCursors.getJobCursor, {
      jobName: DRIFT_CHECK_JOB_NAME,
    })) as string | null;

    // One user per tick — the job's existing per-tick bound.
    let page: { userIds: string[]; continueCursor: string; isDone: boolean };
    try {
      page = await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, {
        cursor: cursor ?? undefined,
        numItems: 1,
      });
    } catch {
      // Stale/invalidated pagination cursor (table churn between weekly ticks):
      // restart the rotation from the top instead of failing the tick.
      page = await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, { numItems: 1 });
    }
    // Profiles without a userId are filtered out of the page — skip past them so
    // one malformed row cannot stall the weekly rotation.
    while (page.userIds.length === 0 && !page.isDone) {
      page = await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, {
        cursor: page.continueCursor,
        numItems: 1,
      });
    }
    // Wrap-around: the persisted cursor can point exactly at the end of the table
    // (the previous tick consumed the last user without learning it was the end).
    // Restart from the top in the same tick so a weekly run never no-ops while
    // users exist. A genuinely empty table (no prior cursor) falls through below.
    if (page.userIds.length === 0 && cursor) {
      page = await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, { numItems: 1 });
      while (page.userIds.length === 0 && !page.isDone) {
        page = await ctx.runQuery(internal.crystal.userProfiles.listUserIdsPage, {
          cursor: page.continueCursor,
          numItems: 1,
        });
      }
    }

    const userId: string | undefined = page.userIds[0];
    if (!userId) {
      // Empty table — reset the rotation so the first future user starts from the top.
      await ctx.runMutation(internal.crystal.jobCursors.setJobCursor, { jobName: DRIFT_CHECK_JOB_NAME });
      return { checked: false, reason: "no_users" };
    }

    const result = await runStatsDriftCheckForUser(ctx, userId);

    // Advance (or reset at end-of-table) only after the check completes, so a
    // failed tick retries the same user next week.
    await ctx.runMutation(internal.crystal.jobCursors.setJobCursor, {
      jobName: DRIFT_CHECK_JOB_NAME,
      cursor: page.isDone ? undefined : page.continueCursor,
    });

    return result;
  },
});

// Internal mutation: records a function_call_metrics row at the entry of the new lightweight
// refreshStatsCacheForAllUsers for bandwidth measurement (M7.5 §F6 acceptance gate).
export const recordRefreshStatsCacheEntry = internalMutation({
  args: {},
  handler: async (ctx) => {
    const existing = await ctx.db
      .query("crystalTelemetry")
      .withIndex("by_user_kind", (q) => q.eq("userId", "__system__").eq("kind", "refresh_stats_cache_entry"))
      .order("desc")
      .first();
    // Only insert once per minute to avoid telemetry spam in tests.
    if (existing && Date.now() - (existing.createdAt ?? 0) < 60_000) return;
    await ctx.db.insert("crystalTelemetry", {
      userId: "__system__",
      kind: "refresh_stats_cache_entry",
      payload: JSON.stringify({ path: "refreshStatsCacheForAllUsers", ts: Date.now() }),
      createdAt: Date.now(),
    });
  },
});

// Internal action: runs computeDashboardTotalsFromSource and writes the result back
// to crystalDashboardTotals, returning the recomputed snapshot. Used by drift-check.
// An action because the recompute pages two tables, and Convex allows one
// paginated query per query or mutation call (ILL-358).
export const computeAndStoreSourceOfTruth = internalAction({
  args: { userId: v.string() },
  handler: async (ctx, { userId }): Promise<DashboardTotalsSnapshot> => {
    const rebuilt = await computeDashboardTotalsFromSource(ctx, userId);
    // Write back the corrected aggregate through the shared writer rather than a
    // hand-built payload. ctx.db.patch is a shallow merge, so any counter missing
    // from a hand-built payload survives the repair with its drifted value while
    // the rest of the row is corrected — and this weekly check is the only path
    // that could have corrected it. Delegating keeps crystalDashboardTotals to a
    // single writer, so the next counter added cannot be missed here.
    await ctx.runMutation(internal.crystal.dashboardTotals.writeSourceTotals, { userId, totals: rebuilt });
    return rebuilt;
  },
});

export const getDashboardTotalsForUser = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    return ctx.db
      .query("crystalDashboardTotals")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
  },
});

export const getCategoryBreakdown = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const safeLimit = clampLimit(limit, 8);

    const memories = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .take(SAFE_QUERY_LIMIT);

    const counts = new Map<string, number>();

    for (const memory of memories) {
      const category = memory.category?.trim() || "uncategorized";
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }

    const total = memories.length;

    return Array.from(counts.entries())
      .map(([category, count]) => ({
        category,
        count,
        percent: total > 0 ? Math.round((count / total) * 100) : 0,
      }))
      .sort((a, b) => b.count - a.count || a.category.localeCompare(b.category))
      .slice(0, safeLimit);
  },
});

export const getTopRecalledMemories = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const safeLimit = clampLimit(limit);

    const memories = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .take(SAFE_QUERY_LIMIT);

    return memories
      .map((memory) => ({
        memoryId: memory._id,
        title: memory.title,
        store: memory.store,
        category: memory.category,
        accessCount: memory.accessCount,
        strength: memory.strength,
        lastAccessedAt: memory.lastAccessedAt,
      }))
      .filter((memory) => memory.accessCount > 0)
      .sort((a, b) => b.accessCount - a.accessCount || b.lastAccessedAt - a.lastAccessedAt)
      .slice(0, safeLimit);
  },
});

export const getNeverRecalledMemories = query({
  args: { limit: v.optional(v.number()) },
  handler: async (ctx, { limit }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const safeLimit = clampLimit(limit);

    const memories = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user", (q) => q.eq("userId", userId).eq("archived", false))
      .take(SAFE_QUERY_LIMIT);

    return memories
      .filter((memory) => memory.accessCount === 0)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, safeLimit)
      .map((memory) => ({
        memoryId: memory._id,
        title: memory.title,
        store: memory.store,
        category: memory.category,
        createdAt: memory.createdAt,
        strength: memory.strength,
      }));
  },
});

export const getCaptureTrend = query({
  args: {
    days: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const now = Date.now();
    const days = clampTrendDays(args.days);
    const startMs = now - days * DAY_MS;
    const dayKeys = buildRecentDayKeys(days);
    const buckets: TrendDayMap = Object.fromEntries(dayKeys.map((key) => [key, 0]));

    const memories = await ctx.db
      .query("crystalMemories")
      .withIndex("by_user_created", (q) =>
        q.eq("userId", userId).gte("createdAt", startMs)
      )
      .order("desc")
      // Memory documents include large embedding vectors, so scanning thousands
      // of rows for a chart can exceed Convex's per-function read limit. Keep
      // this bounded until capture writes maintain a daily aggregate table.
      .take(SAFE_CAPTURE_TREND_LIMIT);

    for (const memory of memories) {
      if (memory.archived) continue;
      if (memory.createdAt < startMs) continue;
      const key = toDateKey(memory.createdAt);
      if (Object.prototype.hasOwnProperty.call(buckets, key)) {
        buckets[key] += 1;
      }
    }

    return dayKeys.map((key) => ({ date: key, count: buckets[key] ?? 0 }));
  },
});

export const getRecallTrend = query({
  args: {
    days: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    // No retained daily recall counter exists. Empty means unavailable, not
    // a fabricated history of zero recalls. Lifetime aggregates remain live.
    return [];
  },
});

export const getTelemetryDiagnosticsForUser = query({
  args: {
    userId: v.optional(v.string()),
    email: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    if (!(await hasTelemetryDiagnosticsAccess(ctx))) {
      throw new Error("Forbidden: telemetry diagnostics require manager or admin role");
    }

    let targetUserId = args.userId?.trim() || null;
    const normalizedEmail = args.email?.trim().toLowerCase() || null;
    if (!targetUserId && normalizedEmail) {
      const user = await (ctx.db as any)
        .query("users")
        .withIndex("email", (q: any) => q.eq("email", normalizedEmail))
        .first();
      targetUserId = user?._id ? String(user._id) : null;
    }
    if (!targetUserId) {
      return { found: false, email: normalizedEmail, userId: null };
    }

    const [totals, statsCache, providerSetting, latestTelemetry] =
      await Promise.all([
        ctx.db
          .query("crystalDashboardTotals")
          .withIndex("by_user", (q: any) => q.eq("userId", targetUserId))
          .first(),
        ctx.db
          .query("crystalStatsCache")
          .withIndex("by_user", (q: any) => q.eq("userId", targetUserId))
          .first(),
        ctx.db
          .query("userProviderSettings")
          .withIndex("by_user_provider", (q: any) => q.eq("userId", targetUserId).eq("provider", "openrouter"))
          .first(),
        ctx.db
          .query("crystalTelemetry")
          .withIndex("by_user_time", (q: any) => q.eq("userId", targetUserId))
          .order("desc")
          .first(),
      ]);

    return {
      found: true,
      email: normalizedEmail,
      userId: targetUserId,
      dashboardTotals: totals
        ? {
            activeMemories: totals.activeMemories ?? 0,
            totalMessages: totals.totalMessages ?? 0,
            updatedAt: totals.updatedAt ?? null,
          }
        : null,
      statsCache: statsCache
        ? {
            computedAt: statsCache.computedAt,
            scannedSample: statsCache.scannedSample,
            totalMemories: statsCache.totalMemories,
          }
        : null,
      providerKey: {
        source: providerSetting ? "personal" : null,
        hasPersonalOpenRouterKey: Boolean(providerSetting),
        keyPrefix: providerSetting?.keyPrefix ?? null,
        keyLast4: (providerSetting as any)?.keyLast4 ?? null,
      },
      latestTelemetryAt: latestTelemetry?.createdAt ?? null,
    };
  },
});

export const getLtmExtractionStats = query({
  args: { hours: v.optional(v.number()) },
  handler: async (ctx, { hours }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const safeHours = typeof hours === "number" && Number.isFinite(hours)
      ? Math.max(1, Math.min(168, Math.trunc(hours)))
      : 24;
    const since = Date.now() - safeHours * 60 * 60 * 1000;
    const rows = await ctx.db
      .query("crystalTelemetry")
      .withIndex("by_user_kind_time", (q) =>
        q.eq("userId", userId).eq("kind", "ltm_extraction").gte("createdAt", since)
      )
      .order("desc")
      .take(500);

    const statuses: Record<LtmExtractionStatus, number> = {
      attempted: 0,
      inserted: 0,
      deduped: 0,
      skipped_low_signal: 0,
      skipped_no_durable_memory: 0,
      skipped_blocked_content: 0,
      skipped_rate_limited: 0,
      skipped_cap: 0,
      error: 0,
    };
    let memoriesInserted = 0;
    let memoriesDeduped = 0;
    let messagesScanned = 0;
    let errorCount = 0;
    const recentErrors: Array<Pick<LtmExtractionRun, "createdAt" | "phase" | "errorName" | "errorMessage" | "threatId" | "windowKey">> = [];
    const recentRuns: LtmExtractionRun[] = [];

    for (const row of rows) {
      const payload = parseTelemetryPayload(row.payload);
      const status = String(payload.status ?? "") as LtmExtractionStatus;
      if (status in statuses) statuses[status] += 1;
      const inserted = Number(payload.inserted ?? 0) || 0;
      const deduped = Number(payload.deduped ?? 0) || 0;
      const scanned = Number(payload.scanned ?? 0) || 0;
      const windows = Number(payload.windows ?? 0) || 0;
      const skipped = Number(payload.skipped ?? 0) || 0;
      const errors = Number(payload.errors ?? 0) || 0;
      memoriesInserted += inserted;
      memoriesDeduped += deduped;
      messagesScanned += scanned;
      errorCount += errors;
      if (recentRuns.length < 20) {
        recentRuns.push({
          createdAt: row.createdAt,
          status,
          phase: typeof payload.phase === "string" ? payload.phase : undefined,
          reason: typeof payload.reason === "string" ? payload.reason : undefined,
          errorName: typeof payload.errorName === "string" ? payload.errorName : undefined,
          errorMessage: typeof payload.errorMessage === "string" ? payload.errorMessage : undefined,
          threatId: typeof payload.threatId === "string" ? payload.threatId : undefined,
          windowKey: typeof payload.windowKey === "string" ? payload.windowKey : undefined,
          messageCount: Number(payload.messageCount ?? 0) || 0,
          scanned,
          windows,
          inserted,
          deduped,
          skipped,
          errors,
        });
      }
      if ((status === "error" || status === "skipped_blocked_content") && recentErrors.length < 10) {
        recentErrors.push({
          createdAt: row.createdAt,
          phase: typeof payload.phase === "string" ? payload.phase : undefined,
          errorName: typeof payload.errorName === "string" ? payload.errorName : undefined,
          errorMessage: typeof payload.errorMessage === "string" ? payload.errorMessage : undefined,
          threatId: typeof payload.threatId === "string" ? payload.threatId : undefined,
          windowKey: typeof payload.windowKey === "string" ? payload.windowKey : undefined,
        });
      }
    }

    return {
      hours: safeHours,
      attempts: statuses.attempted,
      memoriesInserted,
      memoriesDeduped,
      messagesScanned,
      skippedLowSignal: statuses.skipped_low_signal,
      skippedNoDurableMemory: statuses.skipped_no_durable_memory,
      skippedBlockedContent: statuses.skipped_blocked_content,
      skippedRateLimited: statuses.skipped_rate_limited,
      skippedCap: statuses.skipped_cap,
      errors: Math.max(statuses.error, errorCount),
      recentErrors,
      recentRuns,
    };
  },
});
