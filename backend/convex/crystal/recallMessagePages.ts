/**
 * The two message reads of a recall, with the helpers they share with `messages.ts`. Convex loads the whole module of a
 * function for each call, so they live in this small module. `messages.ts` still exports them under their old names.
 */
import { v } from "convex/values";
import type { Doc } from "../_generated/dataModel";
import { internalQuery } from "../_generated/server";

/** Longer messages are cut to this many characters when they are stored. */
export const MAX_MESSAGE_LENGTH = 8000;

export const normalizeText = (value?: string): string | undefined => {
  const trimmed = value?.trim();
  return trimmed?.length ? trimmed : undefined;
};

export const toClampedLimit = (
  value: number | undefined,
  min: number,
  max: number,
  fallback: number,
): number => {
  const requested = Number.isFinite(value ?? NaN)
    ? (value as number)
    : fallback;
  return Math.min(Math.max(Math.floor(requested), min), max);
};

/**
 * ILL-320 (audit A04): rows one query transaction reads for the unscoped recent
 * scan. Legacy `crystalMessages` rows (written before 2026-09-07) still carry a
 * 3,072-float embedding and 8,000-character content, measured at 50.6 KiB
 * per legacy row, so a scan page is capped at 200 rows (about 9.89 MiB)
 * to stay inside the 16 MiB per-function read limit. This is also the most
 * rows the base code read per transaction.
 */
export const RECENT_VISIBLE_SCAN_PAGE = 200;

export type SearchMessageResult = {
  messageId: string;
  role: "user" | "assistant" | "system";
  content: string;
  channel?: string;
  sessionKey?: string;
  turnId?: string;
  turnMessageIndex?: number;
  timestamp: number;
  score: number;
};

/** Raw recall candidates: filtering belongs to the action's refill loop. */
export type RecallMessageCandidate = SearchMessageResult & {
  metadata?: Doc<"crystalMessages">["metadata"];
  /** A row whose identifiers are too long to return: counted as scanned, never visible to anyone. */
  hidden?: true;
};

export type RecallMessagePage = {
  page: RecallMessageCandidate[];
  continueCursor: string;
  isDone: boolean;
};

/**
 * A raw recall page returns every scanned row, visible or not, so what a row weighs on the wire must not depend on
 * what a caller can write into it: with unbounded metadata, channel, sessionKey or turnId, one invisible row decides
 * whether a page fits Convex's 8 MiB return limit, and the page failure is a readable count of invisible rows.
 * The candidate is therefore a bounded projection: content at the write-path cap, metadata reduced to the two project
 * fields, and a row whose identifiers exceed the caps is returned as a stub that is never visible. The worst page is
 * 200 rows of about 30 KB, far below the limit, whatever is stored.
 */
export const RECALL_CANDIDATE_CONTENT_MAX = MAX_MESSAGE_LENGTH;
export const RECALL_CANDIDATE_ID_MAX = 512;       // channel and sessionKey
export const RECALL_CANDIDATE_TURN_MAX = 128;     // turnId
export const RECALL_CANDIDATE_PROJECT_MAX = 256;  // metadata.projectId and metadata.repoSlug

/** Only the project identity the action matches on survives; anything else in the metadata stays in the database. */
export function boundedRecallMetadata(raw: string | undefined): string | undefined {
  if (typeof raw !== "string" || !raw) return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return undefined; }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
  const { projectId, repoSlug } = parsed as Record<string, unknown>;
  const kept: Record<string, string> = {};
  if (typeof projectId === "string" && projectId.length <= RECALL_CANDIDATE_PROJECT_MAX) kept.projectId = projectId;
  if (typeof repoSlug === "string" && repoSlug.length <= RECALL_CANDIDATE_PROJECT_MAX) kept.repoSlug = repoSlug;
  return Object.keys(kept).length ? JSON.stringify(kept) : undefined;
}

/** Content at the write-path cap, cut before a surrogate pair rather than inside it (older rows can exceed the cap). */
const boundedRecallContent = (content: string): string => {
  if (content.length <= RECALL_CANDIDATE_CONTENT_MAX) return content;
  const last = content.charCodeAt(RECALL_CANDIDATE_CONTENT_MAX - 1);
  return content.slice(0, last >= 0xd800 && last <= 0xdbff ? RECALL_CANDIDATE_CONTENT_MAX - 1 : RECALL_CANDIDATE_CONTENT_MAX);
};

const identifiersTooLong = (message: Doc<"crystalMessages">): boolean =>
  (message.channel?.length ?? 0) > RECALL_CANDIDATE_ID_MAX ||
  (message.sessionKey?.length ?? 0) > RECALL_CANDIDATE_ID_MAX ||
  (message.turnId?.length ?? 0) > RECALL_CANDIDATE_TURN_MAX;

const recallMessageCandidate = (
  message: Doc<"crystalMessages">,
  score = 0,
): RecallMessageCandidate => {
  if (identifiersTooLong(message)) {
    return { messageId: String(message._id), role: message.role, content: "", timestamp: message.timestamp, score: 0, hidden: true };
  }
  return {
    messageId: String(message._id),
    role: message.role,
    content: boundedRecallContent(message.content),
    channel: message.channel,
    sessionKey: message.sessionKey,
    timestamp: message.timestamp,
    metadata: boundedRecallMetadata(message.metadata),
    turnId: message.turnId,
    turnMessageIndex: message.turnMessageIndex,
    score,
  };
};

const SEARCH_QUERY_WRAPPER_PAIRS: Array<[string, string]> = [
  ['"', '"'],
  ["'", "'"],
  ["`", "`"],
];

export const unwrapQuotedSearchQuery = (value: string): string => {
  const trimmed = value.trim();

  for (const [open, close] of SEARCH_QUERY_WRAPPER_PAIRS) {
    if (
      trimmed.startsWith(open) &&
      trimmed.endsWith(close) &&
      trimmed.length > open.length + close.length
    ) {
      const inner = trimmed
        .slice(open.length, trimmed.length - close.length)
        .trim();
      if (inner.length > 0) {
        return inner;
      }
    }
  }

  return trimmed;
};

const tokenizeSearchQuery = (value: string): string[] =>
  unwrapQuotedSearchQuery(value)
    .toLowerCase()
    .split(/\s+/)
    .map((word) => word.trim())
    .filter((word) => word.length >= 2);

export const lexicalMessageScore = (query: string, content: string): number => {
  const normalizedQuery = unwrapQuotedSearchQuery(query).toLowerCase();
  const haystack = content.toLowerCase();
  const words = tokenizeSearchQuery(normalizedQuery);
  const exactPhraseBonus =
    normalizedQuery.length >= 2 && haystack.includes(normalizedQuery) ? 5 : 0;
  const prefixBonus =
    normalizedQuery.length >= 2 && haystack.startsWith(normalizedQuery) ? 1 : 0;
  const wordMatches = words.reduce(
    (count, word) => count + (haystack.includes(word) ? 1 : 0),
    0,
  );

  if (exactPhraseBonus === 0 && wordMatches === 0) {
    return 0;
  }

  return (
    exactPhraseBonus + prefixBonus + wordMatches / Math.max(words.length, 1)
  );
};

/**
 * One bounded read for recall's action-side refill. No eligibility filtering
 * here: the action counts every scanned row, then applies all filters together.
 * Channel/session/time constraints use an index where possible. When both
 * scopes are present the action additionally checks the non-indexed scope.
 * Legacy inline vectors are read but never returned.
 */
export const getRecallRecentMessagesPageForUser = internalQuery({
  args: {
    userId: v.string(),
    cursor: v.union(v.string(), v.null()),
    pageSize: v.number(),
    channel: v.optional(v.string()),
    sessionKey: v.optional(v.string()),
    sinceMs: v.optional(v.number()),
    beforeMs: v.optional(v.number()),
  },
  handler: async (ctx, args): Promise<RecallMessagePage> => {
    const channel = normalizeText(args.channel);
    const sessionKey = normalizeText(args.sessionKey);
    const range = (q: any) => {
      if (args.sinceMs !== undefined) q = q.gte("timestamp", args.sinceMs);
      if (args.beforeMs !== undefined) q = q.lte("timestamp", args.beforeMs);
      return q;
    };
    const query = sessionKey
      ? ctx.db.query("crystalMessages").withIndex("by_session_time", (q) =>
          range(q.eq("userId", args.userId).eq("sessionKey", sessionKey)))
      : channel
        ? ctx.db.query("crystalMessages").withIndex("by_channel_time", (q) =>
            range(q.eq("userId", args.userId).eq("channel", channel)))
        : ctx.db.query("crystalMessages").withIndex("by_user_time", (q) =>
            range(q.eq("userId", args.userId)));
    const page = await query.order("desc").paginate({
      cursor: args.cursor,
      numItems: toClampedLimit(args.pageSize, 1, RECENT_VISIBLE_SCAN_PAGE, RECENT_VISIBLE_SCAN_PAGE),
    });
    return {
      page: page.page.map((message) => recallMessageCandidate(message)),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

// Recall filters the request's channel and session in the index. The action
// still checks visibility and every other eligibility filter, and owns the
// per-lane caps. Each call reads at most 200 documents.
export const searchMessagePageForRecall = internalQuery({
  args: {
    userId: v.string(),
    query: v.string(),
    cursor: v.union(v.string(), v.null()),
    pageSize: v.number(),
    channel: v.optional(v.string()),
    sessionKey: v.optional(v.string()),
  },
  handler: async (ctx, args): Promise<RecallMessagePage> => {
    const query = normalizeText(args.query);
    if (!query) return { page: [], continueCursor: "", isDone: true };
    // Unwrap once and paginate exactly once. Do not merge a recent read in
    // this transaction: 400 legacy rows would exceed the 16 MiB read limit.
    const normalizedQuery = unwrapQuotedSearchQuery(query);
    const channel = normalizeText(args.channel);
    const sessionKey = normalizeText(args.sessionKey);
    const page = await ctx.db.query("crystalMessages")
      .withSearchIndex("search_content_scoped", (q) => {
        let search = q.search("content", normalizedQuery).eq("userId", args.userId);
        if (channel) search = search.eq("channel", channel);
        if (sessionKey) search = search.eq("sessionKey", sessionKey);
        return search;
      })
      .paginate({ cursor: args.cursor, numItems: toClampedLimit(args.pageSize, 1, RECENT_VISIBLE_SCAN_PAGE, RECENT_VISIBLE_SCAN_PAGE) });
    return {
      page: page.page.map((message) => recallMessageCandidate(message, lexicalMessageScore(normalizedQuery, message.content))),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});
