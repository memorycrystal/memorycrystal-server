import { internalMutation, internalQuery, mutation, query, type DatabaseReader } from "../_generated/server";
import { internal } from "../_generated/api";
import { v, ConvexError } from "convex/values";
import { stableUserId } from "./auth";
import { normalizeRoles } from "./permissions";
import { resolveEffectiveUserId } from "./impersonation";
import { getUnlimitedEmails } from "./adminEmails";
import { resolveSensoryRawTtlDays } from "./retention";
import {
  capacityPolicyToTier,
  resolveCapacityPolicyId,
} from "../../shared/capacityPolicy";

export type UserTier = "free" | "starter" | "pro" | "ultra" | "unlimited";

const PRO_PRODUCT_ID = "hosted-billing-product:pro_product_id"; // hosted-only Polar product ID, scrubbed from public distributions
const ULTRA_PRODUCT_ID = "hosted-billing-product:ultra_product_id"; // hosted-only Polar product ID, scrubbed from public distributions

function pickLatestProfile<T extends { updatedAt?: number }>(profiles: T[]): T | undefined {
  return profiles.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0];
}

function normalizePlan(plan: string): string {
  // Strip common suffixes like "_monthly", "_yearly", "_annual", "_trial"
  return plan.replace(/_(monthly|yearly|annual|trial|m|y)$/, "");
}

export function deriveTier(profile: {
  subscriptionStatus?: string;
  plan?: string;
  capacityPolicy?: string;
  entitlementExpiresAt?: number;
  entitlementGraceEndsAt?: number;
  entitlementRevokedAt?: number;
} | null | undefined): UserTier {
  if (profile?.capacityPolicy || process.env.CRYSTAL_BACKEND === "local") {
    return capacityPolicyToTier(resolveCapacityPolicyId(profile, {
      backend: process.env.CRYSTAL_BACKEND,
    }));
  }
  if (profile?.subscriptionStatus === "unlimited") return "unlimited";
  if (profile?.subscriptionStatus !== "active" && profile?.subscriptionStatus !== "trialing") return "free";

  const rawPlan = (profile?.plan ?? "").toLowerCase();
  const plan = normalizePlan(rawPlan);
  if (plan === ULTRA_PRODUCT_ID || plan === "ultra") return "ultra";
  if (plan === PRO_PRODUCT_ID || plan === "pro") return "pro";
  if (plan === "starter") return "starter";

  return "pro";
}

async function getOrCreateProfileForUser(
  ctx: any,
  userId: string,
  email?: string | null,
): Promise<any> {
  // Resolve email/name from users table — handles callers that omit email
  // and provides the name which callers never have.
  const userRecord = await ctx.db.get(userId as any);
  const resolvedEmail = email ?? (userRecord as any)?.email ?? null;
  const resolvedName: string | undefined = (userRecord as any)?.name ?? undefined;

  const normalizedEmail = (resolvedEmail ?? "").toLowerCase();
  const isUnlimitedEmail = getUnlimitedEmails().includes(normalizedEmail);

  const existingProfiles = await ctx.db
    .query("crystalUserProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .collect();
  const existing: any = pickLatestProfile(existingProfiles);

  if (existing) {
    const now = Date.now();
    const normalizedRoles = normalizeRoles(existing.roles);
    const needsRolePatch = !existing.roles || existing.roles.length === 0;

    if (isUnlimitedEmail && existing.subscriptionStatus !== "unlimited") {
      await ctx.db.patch(existing._id, {
        subscriptionStatus: "unlimited",
        plan: "unlimited",
        roles: normalizedRoles,
        updatedAt: now,
      });
      return {
        ...existing,
        subscriptionStatus: "unlimited",
        plan: "unlimited",
        roles: normalizedRoles,
        updatedAt: now,
      };
    }

    if (needsRolePatch) {
      await ctx.db.patch(existing._id, {
        roles: normalizedRoles,
        updatedAt: now,
      });
      return { ...existing, roles: normalizedRoles, updatedAt: now };
    }

    return { ...existing, roles: normalizedRoles };
  }

  const now = Date.now();
  const id = await ctx.db.insert("crystalUserProfiles", {
    userId,
    subscriptionStatus: isUnlimitedEmail ? "unlimited" : "inactive",
    plan: isUnlimitedEmail ? "unlimited" : undefined,
    roles: ["subscriber"],
    createdAt: now,
    updatedAt: now,
  });

  // Schedule welcome email for new profiles
  await ctx.scheduler.runAfter(0, internal.crystal.emailEngine.sendTemplateEmail, {
    userId,
    templateSlug: "welcome",
  });

  // Notify admin of new signup
  await ctx.scheduler.runAfter(0, internal.crystal.emailEngine.sendAdminNotificationEmail, {
    eventType: "new_signup",
    userEmail: resolvedEmail ?? "unknown",
    userName: resolvedName,
  });

  return await ctx.db.get(id);
}

export const createOrGet = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    return await getOrCreateProfileForUser(ctx, userId, identity.email ?? null);
  },
});

export const ensureProfileForUserInternal = internalMutation({
  args: { userId: v.string(), email: v.optional(v.string()) },
  handler: async (ctx, { userId, email }) => {
    return await getOrCreateProfileForUser(ctx, userId, email);
  },
});

export const grantUnlimitedByUserId = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    const profile = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .first();
    if (!profile) {
      // Create profile if it doesn't exist
      const now = Date.now();
      await ctx.db.insert("crystalUserProfiles", {
        userId,
        subscriptionStatus: "unlimited",
        plan: "unlimited",
        roles: ["subscriber"],
        createdAt: now,
        updatedAt: now,
      });
      return { created: true };
    }
    await ctx.db.patch(profile._id, {
      subscriptionStatus: "unlimited",
      plan: "unlimited",
      updatedAt: Date.now(),
    });
    return { updated: true };
  },
});

export const grantAdminByUserIdInternal = internalMutation({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    const profile = pickLatestProfile(profiles);
    if (!profile) {
      throw new Error("User profile not found");
    }

    const roles = Array.from(new Set([...normalizeRoles(profile.roles), "admin" as const]));
    await ctx.db.patch(profile._id, {
      roles,
      updatedAt: Date.now(),
    });
    return { profileId: profile._id, userId, roles };
  },
});

export const grantUnlimitedBySelf = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    if (!getUnlimitedEmails().includes((identity.email ?? "").toLowerCase())) {
      throw new Error("Not authorized for unlimited plan");
    }
    const userId = stableUserId(identity.subject);
    const profile = await getOrCreateProfileForUser(ctx, userId, identity.email ?? null);
    await ctx.db.patch(profile._id, {
      subscriptionStatus: "unlimited",
      plan: "unlimited",
      updatedAt: Date.now(),
    });
    return { ok: true };
  },
});

export const getByUser = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);
    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    return pickLatestProfile(profiles) ?? null;
  },
});

export const isSubscribed = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return false;

    const email = (identity.email ?? "").toLowerCase();
    if (getUnlimitedEmails().includes(email)) return true;

    const userId = stableUserId(identity.subject);
    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    const profile = pickLatestProfile(profiles);
    return (
      profile?.subscriptionStatus === "active" ||
      profile?.subscriptionStatus === "trialing" ||
      profile?.subscriptionStatus === "unlimited"
    );
  },
});

/** Tier from the user's latest profile row. Shared by getUserTier and the
 *  cost breaker so the two can never disagree. */
export async function resolveUserTierFromDb(db: DatabaseReader, userId: string): Promise<UserTier> {
  const profiles = await db
    .query("crystalUserProfiles")
    .withIndex("by_user", (q) => q.eq("userId", userId))
    .collect();
  return deriveTier(pickLatestProfile(profiles));
}

export const getUserTier = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }): Promise<UserTier> => {
    return resolveUserTierFromDb(ctx.db, userId);
  },
});

export const getUserTierInfo = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }): Promise<{
    tier: UserTier;
    sensoryRawTtlDays: number;
  }> => {
    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();
    const profile = pickLatestProfile(profiles);
    const tier = deriveTier(profile);
    return {
      tier,
      sensoryRawTtlDays: resolveSensoryRawTtlDays(tier, profile?.sensoryRawTtlDaysOverride ?? null),
    };
  },
});

export const getCurrentUserTier = query({
  args: { asUserId: v.optional(v.string()) },
  handler: async (ctx, { asUserId }): Promise<UserTier> => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const email = (identity.email ?? "").toLowerCase();

    const actorUserId = stableUserId(identity.subject);
    const userId = await resolveEffectiveUserId(ctx, actorUserId, asUserId);
    if (userId === actorUserId && getUnlimitedEmails().includes(email)) return "unlimited";

    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q) => q.eq("userId", userId))
      .collect();

    return deriveTier(pickLatestProfile(profiles));
  },
});



// Internal helpers for webhook/server jobs
export const getByUserInternal = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) =>
    ctx.db.query("crystalUserProfiles").withIndex("by_user", (q) => q.eq("userId", userId)).first(),
});




// Used by background jobs to iterate all users
export const listAllUserIds = internalQuery({
  args: {},
  handler: async (ctx) => {
    const profiles = await ctx.db.query("crystalUserProfiles").collect();
    return profiles.map((p) => p.userId).filter((id): id is string => !!id);
  },
});

// Paginated variant for cost-bounded background rotation: reads a single page
// of profiles per call instead of collecting the whole table. Callers persist
// continueCursor (e.g. in crystalJobCursors) and resume next tick.
export const listUserIdsPage = internalQuery({
  args: { cursor: v.optional(v.string()), numItems: v.number() },
  handler: async (ctx, args) => {
    const page = await ctx.db
      .query("crystalUserProfiles")
      .paginate({ cursor: args.cursor ?? null, numItems: Math.min(Math.max(Math.trunc(args.numItems), 1), 500) });
    return {
      userIds: page.page.map((p) => p.userId).filter((id): id is string => !!id),
      continueCursor: page.continueCursor,
      isDone: page.isDone,
    };
  },
});

// CLI-friendly: list all profiles with user email/name for admin inspection
export const listAllProfilesAdmin = internalQuery({
  args: {
    cursor: v.optional(v.string()),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const pageSize = Math.min(Math.max(args.limit ?? 100, 1), 250);
    const page: any = await ctx.db.query("crystalUserProfiles").order("desc").paginate({
      cursor: args.cursor ?? null,
      numItems: pageSize,
    });

    const profiles = page.page as Array<any>;
    const uniqueUserIds = Array.from(new Set(profiles.map((profile) => profile.userId).filter(Boolean)));
    const users = await Promise.all(
      uniqueUserIds.map(async (userId) => [userId, await ctx.db.get(userId as any).catch(() => null)] as const)
    );
    const usersById = new Map(users);

    const results = profiles.map((p) => {
      const user = p.userId ? usersById.get(p.userId) ?? null : null;
      return {
        userId: p.userId,
        email: (user as any)?.email ?? null,
        name: (user as any)?.name ?? null,
        subscriptionStatus: p.subscriptionStatus,
        plan: p.plan ?? null,
        roles: (p as any).roles ?? [],
        createdAt: new Date(p.createdAt).toISOString(),
        updatedAt: new Date(p.updatedAt).toISOString(),
        polarCustomerId: p.polarCustomerId ?? null,
        polarSubscriptionId: p.polarSubscriptionId ?? null,
        trialEndsAt: p.trialEndsAt ? new Date(p.trialEndsAt).toISOString() : null,
      };
    });

    return {
      profiles: results,
      continueCursor: (page as any).continueCursor as string | null,
      isDone: Boolean(page.isDone),
    };
  },
});


// Internal version — used by polarWebhook.ts httpAction (no token required, server-side only)
export const upsertSubscriptionByUserInternal = internalMutation({
  args: {
    userId: v.string(),
    polarSubscriptionId: v.optional(v.string()),
    polarCustomerId: v.optional(v.string()),
    subscriptionStatus: v.union(
      v.literal("active"), v.literal("inactive"), v.literal("cancelled"), v.literal("trialing")
    ),
    plan: v.optional(v.string()),
    trialEndsAt: v.optional(v.number()),
  },
  handler: async (ctx, { userId, ...fields }) => {
    const profile = await getOrCreateProfileForUser(ctx, userId);
    await ctx.db.patch(profile._id, { ...fields, updatedAt: Date.now() });
    return { profileId: profile._id };
  },
});

export const getCurrentUser = query({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) return null;

    const userId = stableUserId(identity.subject);
    const user = (await ctx.db.get(userId as any)) as { email?: string | null; name?: string | null } | null;
    const authAccounts = await ctx.db
      .query("authAccounts")
      .withIndex("userIdAndProvider", (q) => q.eq("userId", userId as any))
      .collect();

    const signInMethods = Array.from(new Set(authAccounts.map((account) => account.provider))).sort();

    return {
      userId,
      email: user?.email ?? identity.email ?? null,
      name: user?.name ?? identity.name ?? null,
      signInMethods,
      hasPassword: signInMethods.includes("password"),
    };
  },
});


/**
 * Update the display name for the currently authenticated user.
 * Patches the convex-auth `users` table directly.
 */
export const updateDisplayName = mutation({
  args: { name: v.string() },
  handler: async (ctx, args) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject) as any;
    const name = args.name.trim();
    if (!name) throw new Error("Name cannot be empty");
    if (name.length > 80) throw new Error("Name too long (max 80 characters)");
    await ctx.db.patch(userId, { name });
    return { ok: true };
  },
});

/**
 * Disconnect a provider (sign-in method) from the currently authenticated user.
 *
 * This is a session-derived mutation: it only ever operates on the caller's own
 * user (from `ctx.auth.getUserIdentity()`), never on an arbitrary `userId`, so
 * one user can never detach another user's account. It removes every
 * `authAccounts` row for the given provider that belongs to the caller.
 *
 * Last-credential guard: mirrors the `signInMethods` / `hasPassword` derivation
 * in `getCurrentUser` above — the caller's distinct `authAccounts.provider`
 * values ARE their credentials. We refuse the disconnect whenever it would
 * leave the user with zero remaining sign-in methods (which would lock them out
 * of the account permanently). The frontend must offer "set a password" /
 * "connect another provider" before the last method can be removed.
 *
 * (Exposed as a public, auth-gated `mutation` rather than an `internalMutation`
 * because the account page's Disconnect button calls it via `useMutation`, and
 * only public mutations are client-callable. Trust comes from the session, not
 * from the caller supplying a user id.)
 */
export const disconnectAuthAccount = mutation({
  args: { provider: v.string() },
  handler: async (ctx, { provider }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const userId = stableUserId(identity.subject);

    const authAccounts = await ctx.db
      .query("authAccounts")
      .withIndex("userIdAndProvider", (q) => q.eq("userId", userId as any))
      .collect();

    const targets = authAccounts.filter((account) => account.provider === provider);
    if (targets.length === 0) {
      throw new ConvexError({
        code: "PROVIDER_NOT_CONNECTED",
        message: `No ${provider} sign-in method is connected to your account.`,
      });
    }

    // signInMethods = distinct providers on the user (same as getCurrentUser).
    const remainingProviders = Array.from(
      new Set(
        authAccounts
          .filter((account) => account.provider !== provider)
          .map((account) => account.provider),
      ),
    ).sort();

    if (remainingProviders.length === 0) {
      throw new ConvexError({
        code: "LAST_CREDENTIAL",
        message:
          "You can't remove your only sign-in method. Add a password or connect " +
          "another provider first, then disconnect this one.",
      });
    }

    for (const account of targets) {
      await ctx.db.delete(account._id);
    }

    return {
      ok: true,
      disconnected: provider,
      signInMethods: remainingProviders,
      hasPassword: remainingProviders.includes("password"),
    };
  },
});
