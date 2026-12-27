import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import { deriveTier } from "./userProfiles";
import { getMemoryAllowance } from "../../shared/tierLimits";
import { nonKbActiveFromTotals } from "./dashboardTotals";
import { logError, logLabel } from "./crypto";

const TWELVE_HOURS = 12 * 60 * 60 * 1000;
const ONE_DAY = 24 * 60 * 60 * 1000;
const FIVE_DAYS = 5 * ONE_DAY;
const SEVEN_DAYS = 7 * ONE_DAY;
const THIRTY_DAYS = 30 * ONE_DAY;
const SIXTY_DAYS = 60 * ONE_DAY;
const FORTY_EIGHT_HOURS = 48 * 60 * 60 * 1000;

/** Lifetime cap for onboarding-nudge. */
const ONBOARDING_NUDGE_MAX = 2;
/** Lifetime cap for reengagement-7day, across every inactive streak. */
const REENGAGEMENT_MAX = 3;

// Pagination constants. Previously each email cron scanned exactly 5000 rows per
// query — at scale, users past that cap silently dropped out of trial reminders,
// engagement checks, and usage warnings. These queries now accept an opaque cursor
// so the action can loop through the full table in bounded batches.
const EMAIL_CRON_PAGE_SIZE = 500;

// ── Internal queries used by cron actions ────────────────────────────

export const listTrialingProfilesPage = internalQuery({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_subscription_status", (q) => q.eq("subscriptionStatus", "trialing"))
      .paginate({ numItems: EMAIL_CRON_PAGE_SIZE, cursor: args.cursor ?? null });
    return {
      page: result.page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

export const listAllProfilesPage = internalQuery({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("crystalUserProfiles")
      .paginate({ numItems: EMAIL_CRON_PAGE_SIZE, cursor: args.cursor ?? null });
    return {
      page: result.page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

/**
 * Sent rows for one account and template, oldest first. Failed and skipped
 * rows do not count toward a lifecycle cap.
 */
export const listSentForUserTemplate = internalQuery({
  args: {
    userId: v.string(),
    templateSlug: v.string(),
  },
  handler: async (ctx, args) => {
    const rows = await ctx.db
      .query("crystalEmailLog")
      .withIndex("by_user_template", (q) =>
        q.eq("userId", args.userId).eq("templateSlug", args.templateSlug),
      )
      .collect();
    return rows
      .filter((row) => row.status === "sent")
      .map((row) => row.sentAt)
      .sort((a, b) => a - b);
  },
});

export const listApiKeysByUserPage = internalQuery({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("crystalApiKeys")
      .paginate({ numItems: EMAIL_CRON_PAGE_SIZE, cursor: args.cursor ?? null });
    return {
      page: result.page.filter((key: any) => key.active !== false),
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

export const listDashboardTotalsPage = internalQuery({
  args: {
    cursor: v.optional(v.union(v.string(), v.null())),
  },
  handler: async (ctx, args) => {
    const result = await ctx.db
      .query("crystalDashboardTotals")
      .paginate({ numItems: EMAIL_CRON_PAGE_SIZE, cursor: args.cursor ?? null });
    return {
      page: result.page,
      continueCursor: result.continueCursor,
      isDone: result.isDone,
    };
  },
});

async function collectAllPages<T>(
  fetchPage: (cursor: string | null) => Promise<{ page: T[]; continueCursor: string | null; isDone: boolean }>,
  maxPages = 100,
): Promise<T[]> {
  const all: T[] = [];
  let cursor: string | null = null;
  let pages = 0;
  while (pages < maxPages) {
    const { page, continueCursor, isDone } = await fetchPage(cursor);
    all.push(...page);
    pages += 1;
    if (isDone) break;
    cursor = continueCursor;
  }
  return all;
}

// ── Cadence helpers ──────────────────────────────────────────────────

type TrialProfile = {
  userId: string;
  createdAt: number;
  subscriptionStatus?: string;
  trialEndsAt?: number;
  plan?: string;
};
type ApiKeyRow = {
  userId: string;
  lastUsedAt?: number;
  expiresAt?: number;
};
type DashboardTotalsRow = {
  userId: string;
  activeMemories: number;
  knowledgeBaseMemories?: number;
};

/** Sent timestamps for this account and template, oldest first. */
async function sentAtFor(
  ctx: ActionCtx,
  userId: string,
  templateSlug: string,
): Promise<number[]> {
  return await ctx.runQuery(internal.crystal.emailCrons.listSentForUserTemplate, {
    userId,
    templateSlug,
  });
}

function sentSince(sentAt: number[], since: number): boolean {
  return sentAt.some((at) => at >= since);
}

function sentAfter(sentAt: number[], after: number): boolean {
  return sentAt.some((at) => at > after);
}

function latestSent(sentAt: number[]): number | undefined {
  return sentAt.length > 0 ? sentAt[sentAt.length - 1] : undefined;
}

/**
 * ILL-183 — a capped tier has a real Memory Allowance; 0 / NaN is a hard error.
 * ILL-553 — `null` is no allowance (Unlimited). Skip the mail; never throw.
 */
export function resolveUsageWarningSlug(
  used: number,
  limit: number | null,
): "usage-warning-95" | "usage-warning-80" | null {
  if (limit === null) return null;
  if (!Number.isFinite(used) || !Number.isFinite(limit) || limit <= 0) {
    throw new Error("Memory Allowance is unset");
  }
  const pct = used / limit;
  if (pct >= 0.95) return "usage-warning-95";
  if (pct >= 0.8) return "usage-warning-80";
  return null;
}

// ── Exclusive check lease ────────────────────────────────────────────
//
// Eligibility is read in queries and the send happens in a later action, so
// two overlapping invocations of the same check would both send. The lease is
// one row per check name, taken before that read.

const CHECK_LEASE_TTL_MS = 15 * 60 * 1000;

export const acquireCheckLease = internalMutation({
  args: {
    name: v.string(),
    holder: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    const existing = await ctx.db
      .query("crystalCheckLeases")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();
    if (existing && existing.expiresAt > now) {
      return { acquired: false as const };
    }
    const expiresAt = now + CHECK_LEASE_TTL_MS;
    if (existing) {
      await ctx.db.patch(existing._id, { holder: args.holder, expiresAt });
    } else {
      await ctx.db.insert("crystalCheckLeases", {
        name: args.name,
        holder: args.holder,
        expiresAt,
      });
    }
    return { acquired: true as const, expiresAt };
  },
});

export const releaseCheckLease = internalMutation({
  args: {
    name: v.string(),
    holder: v.string(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db
      .query("crystalCheckLeases")
      .withIndex("by_name", (q) => q.eq("name", args.name))
      .unique();
    // A takeover already replaced this holder. Leave that lease in place.
    if (!existing || existing.holder !== args.holder) return;
    await ctx.db.delete(existing._id);
  },
});

async function runExclusiveCheck(
  ctx: ActionCtx,
  name: string,
  body: () => Promise<void>,
): Promise<void> {
  const holder = crypto.randomUUID();
  const lease = await ctx.runMutation(internal.crystal.emailCrons.acquireCheckLease, {
    name,
    holder,
  });
  if (!lease.acquired) {
    console.log(`[${name}] skipped: already_running`);
    return;
  }
  try {
    await body();
  } finally {
    await ctx.runMutation(internal.crystal.emailCrons.releaseCheckLease, { name, holder });
  }
}

// ── Trial reminder cron ──────────────────────────────────────────────

export const checkTrialReminders = internalAction({
  args: {},
  handler: async (ctx) => {
    await runExclusiveCheck(ctx, "checkTrialReminders", async () => {
      const profiles = await collectAllPages<TrialProfile>((cursor) =>
        ctx.runQuery(internal.crystal.emailCrons.listTrialingProfilesPage, { cursor })
      );
      const now = Date.now();

      for (const profile of profiles) {
        if (!profile.trialEndsAt) continue;
        const remaining = profile.trialEndsAt - now;

        const tier = deriveTier(profile);
        const tierLabel = tier.charAt(0).toUpperCase() + tier.slice(1);
        const expiryDate = new Date(profile.trialEndsAt).toLocaleDateString("en-US", {
          month: "long",
          day: "numeric",
          year: "numeric",
        });

        // Once per trial: a send on or after trialEndsAt − 7 days belongs to this trial.
        const trialWindowStart = profile.trialEndsAt - SEVEN_DAYS;

        // 3-day reminder: remaining between 2.5 and 3.5 days
        if (
          remaining > 3 * ONE_DAY - TWELVE_HOURS &&
          remaining < 3 * ONE_DAY + TWELVE_HOURS &&
          !sentSince(await sentAtFor(ctx, profile.userId, "trial-ending-3day"), trialWindowStart)
        ) {
          try {
            await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
              userId: profile.userId,
              templateSlug: "trial-ending-3day",
              variables: { planName: tierLabel, expiryDate },
            });
          } catch (error) {
            console.error("[checkTrialReminders] failed to send trial-ending-3day", {
              userId: await logLabel(profile.userId),
              error: await logError(error, profile.userId),
            });
          }
        }

        // 1-day reminder: remaining between 0.5 and 1.5 days
        if (
          remaining > ONE_DAY - TWELVE_HOURS &&
          remaining < ONE_DAY + TWELVE_HOURS &&
          !sentSince(await sentAtFor(ctx, profile.userId, "trial-ending-1day"), trialWindowStart)
        ) {
          try {
            await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
              userId: profile.userId,
              templateSlug: "trial-ending-1day",
              variables: { planName: tierLabel, expiryDate },
            });
          } catch (error) {
            console.error("[checkTrialReminders] failed to send trial-ending-1day", {
              userId: await logLabel(profile.userId),
              error: await logError(error, profile.userId),
            });
          }
        }
      }
    });
  },
});

// ── Trial expired cron ───────────────────────────────────────────────

export const checkTrialExpired = internalAction({
  args: {},
  handler: async (ctx) => {
    await runExclusiveCheck(ctx, "checkTrialExpired", async () => {
      const profiles = await collectAllPages<TrialProfile>((cursor) =>
        ctx.runQuery(internal.crystal.emailCrons.listAllProfilesPage, { cursor })
      );
      const now = Date.now();

      for (const profile of profiles) {
        if (!profile.trialEndsAt || profile.trialEndsAt >= now) continue;
        if (profile.subscriptionStatus === "active") continue;
        // Only the week after trialEndsAt. Older trials are not a backlog.
        if (now - profile.trialEndsAt > SEVEN_DAYS) continue;

        // Once per trial: any sent row on or after trialEndsAt already covered it.
        if (sentSince(await sentAtFor(ctx, profile.userId, "trial-expired"), profile.trialEndsAt)) continue;

        const tier = deriveTier(profile);
        const tierLabel = tier.charAt(0).toUpperCase() + tier.slice(1);

        try {
          await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
            userId: profile.userId,
            templateSlug: "trial-expired",
            variables: { planName: tierLabel },
          });
        } catch (error) {
          console.error("[checkTrialExpired] failed to send trial-expired", {
            userId: await logLabel(profile.userId),
            error: await logError(error, profile.userId),
          });
        }
      }
    });
  },
});

// ── Engagement check cron ────────────────────────────────────────────

export const checkEngagement = internalAction({
  args: {},
  handler: async (ctx) => {
    await runExclusiveCheck(ctx, "checkEngagement", async () => {
      const profiles = await collectAllPages<TrialProfile>((cursor) =>
        ctx.runQuery(internal.crystal.emailCrons.listAllProfilesPage, { cursor })
      );
      const apiKeys = await collectAllPages<ApiKeyRow>((cursor) =>
        ctx.runQuery(internal.crystal.emailCrons.listApiKeysByUserPage, { cursor })
      );
      const dashboardTotals = await collectAllPages<DashboardTotalsRow>((cursor) =>
        ctx.runQuery(internal.crystal.emailCrons.listDashboardTotalsPage, { cursor })
      );
      const now = Date.now();

      // Build lookup maps
      const apiKeysByUser = new Map<string, ApiKeyRow[]>();
      for (const key of apiKeys) {
        const existing = apiKeysByUser.get(key.userId) ?? [];
        existing.push(key);
        apiKeysByUser.set(key.userId, existing);
      }

      const totalsByUser = new Map<string, DashboardTotalsRow>();
      for (const t of dashboardTotals) {
        totalsByUser.set(t.userId, t);
      }

      for (const profile of profiles) {
        const userId = profile.userId;

        // 1. Onboarding nudge: older than 48h, younger than 30 days, no API keys.
        // At most twice, ever, and at least 5 days apart. Accounts older than
        // 30 days are outside the window, so a long outage does not catch them up.
        if (
          now - profile.createdAt > FORTY_EIGHT_HOURS &&
          now - profile.createdAt < THIRTY_DAYS &&
          !apiKeysByUser.has(userId)
        ) {
          const sent = await sentAtFor(ctx, userId, "onboarding-nudge");
          const last = latestSent(sent);
          if (
            sent.length < ONBOARDING_NUDGE_MAX &&
            (last === undefined || now - last >= FIVE_DAYS)
          ) {
            try {
              await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
                userId,
                templateSlug: "onboarding-nudge",
              });
            } catch (error) {
              console.error("[checkEngagement] failed to send onboarding-nudge", {
                userId: await logLabel(userId),
                error: await logError(error, userId),
              });
            }
          }
        }

        // 2. Usage warnings — same non-KB active count Forgetting uses.
        const tier = deriveTier(profile);
        const totals = totalsByUser.get(userId);
        if (totals) {
          const usage = nonKbActiveFromTotals(totals);
          const limit = getMemoryAllowance(tier);
          const warningSlug = resolveUsageWarningSlug(usage, limit);

          // At most once per template every 30 days. Unlimited never reaches here.
          if (
            warningSlug &&
            !sentSince(await sentAtFor(ctx, userId, warningSlug), now - THIRTY_DAYS)
          ) {
            try {
              await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
                userId,
                templateSlug: warningSlug,
                variables: {
                  used: String(usage),
                  limit: String(limit),
                  planName: tier.charAt(0).toUpperCase() + tier.slice(1),
                },
              });
            } catch (error) {
              console.error(`[checkEngagement] failed to send ${warningSlug}`, {
                userId: await logLabel(userId),
                error: await logError(error, userId),
              });
            }
          }
        }

        // 3. Re-engagement: has memories, and the latest key use is between
        // 7 and 60 days ago. Longer dormancy is not a backlog to catch up.
        const userKeys = apiKeysByUser
          .get(userId)
          ?.filter((key: any) => !key.expiresAt || key.expiresAt >= now);
        const totalsForUser = totalsByUser.get(userId);
        if (
          userKeys &&
          userKeys.length > 0 &&
          totalsForUser &&
          totalsForUser.activeMemories > 0
        ) {
          const latestUsed = Math.max(...userKeys.map((k: any) => k.lastUsedAt ?? 0));
          const idleFor = now - latestUsed;
          if (latestUsed > 0 && idleFor > SEVEN_DAYS && idleFor <= SIXTY_DAYS) {
            // Once per inactive streak (a send after latestUsed already covered
            // this streak) and at most three times in the account's lifetime.
            const sent = await sentAtFor(ctx, userId, "reengagement-7day");
            if (sent.length < REENGAGEMENT_MAX && !sentAfter(sent, latestUsed)) {
              try {
                await ctx.runAction(internal.crystal.emailEngine.sendTemplateEmail, {
                  userId,
                  templateSlug: "reengagement-7day",
                  variables: {
                    memoriesCount: String(totalsForUser.activeMemories),
                  },
                });
              } catch (error) {
                console.error("[checkEngagement] failed to send reengagement-7day", {
                  userId: await logLabel(userId),
                  error: await logError(error, userId),
                });
              }
            }
          }
        }
      }
    });
  },
});
