import { v } from "convex/values";
import { mutation, query } from "../_generated/server";
import { stableUserId } from "./auth";
import { hasRole, normalizeRoles } from "./permissions";
import { internal } from "../_generated/api";

const DASHBOARD_AUDIT_KEY_HASH = "dashboard";
const IMPERSONATION_SESSION_TTL_MS = 30 * 60 * 1000;

// Legacy rows written before expiresAt existed are capped at startedAt + TTL (D5(b)).
function sessionExpiresAt(session: { expiresAt?: number; startedAt: number }): number {
  return session.expiresAt ?? session.startedAt + IMPERSONATION_SESSION_TTL_MS;
}

async function getLatestProfileByUserId(ctx: any, userId: string) {
  try {
    const profiles = await ctx.db
      .query("crystalUserProfiles")
      .withIndex("by_user", (q: any) => q.eq("userId", userId))
      .collect();
    return profiles.sort((a: any, b: any) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))[0] ?? null;
  } catch {
    // If schema/index isn't available yet, fail closed and treat as no profile.
    return null;
  }
}

async function getActorRoleState(ctx: any, actorUserId: string) {
  const actorProfile = await getLatestProfileByUserId(ctx, actorUserId);
  const actorRoles = normalizeRoles(actorProfile?.roles);
  return {
    actorRoles,
    canImpersonate: hasRole(actorRoles, "manager") || hasRole(actorRoles, "admin"),
    isAdmin: hasRole(actorRoles, "admin"),
  };
}

async function audit(ctx: any, actorUserId: string, action: string, meta?: Record<string, unknown>) {
  await ctx.runMutation(internal.crystal.mcp.writeAuditLog, {
    userId: actorUserId,
    keyHash: DASHBOARD_AUDIT_KEY_HASH,
    action,
    ts: Date.now(),
    actorUserId,
    meta: meta ? JSON.stringify(meta) : undefined,
  });
}

// All active rows for an actor. by_actor_active has no time field, so rows come
// back oldest-first by _creationTime; never rely on .first() to pick the live one.
async function listActiveSessionRows(ctx: any, actorUserId: string) {
  return await ctx.db
    .query("crystalImpersonationSessions")
    .withIndex("by_actor_active", (q: any) => q.eq("actorUserId", actorUserId).eq("active", true))
    .collect();
}

function newestSession(rows: any[]): any {
  let best: any = null;
  for (const row of rows) {
    if (!best || row.startedAt > best.startedAt || (row.startedAt === best.startedAt && row._creationTime > best._creationTime)) {
      best = row;
    }
  }
  return best;
}

async function getActiveSessionByActor(ctx: any, actorUserId: string) {
  try {
    const rows = await listActiveSessionRows(ctx, actorUserId);
    const now = Date.now();
    const live = [];
    for (const row of rows) {
      if (now > sessionExpiresAt(row)) {
        // Lazy expiry, best effort: queries cannot write, and a failed patch must
        // not hide a newer live row.
        try {
          await ctx.db.patch(row._id, { active: false });
        } catch {
          // ignore
        }
        continue;
      }
      live.push(row);
    }
    return newestSession(live);
  } catch {
    // If table/index isn't available yet in an environment, disable impersonation gracefully.
    return null;
  }
}

export async function retireUnauthorizedImpersonationSessions(
  ctx: any,
  sessionActorUserId: string,
  { priorCanImpersonate }: { priorCanImpersonate: boolean },
) {
  const rows = await listActiveSessionRows(ctx, sessionActorUserId);
  if (!rows.length) return [];

  const { canImpersonate, isAdmin } = await getActorRoleState(ctx, sessionActorUserId);
  const now = Date.now();
  const retired: Array<{ sessionId: string; targetUserId: string }> = [];

  for (const row of rows) {
    if (now > sessionExpiresAt(row)) {
      // R3(a): close expired rows exactly as lazy expiry does (no audit, no endedAt).
      await ctx.db.patch(row._id, { active: false });
      continue;
    }

    let shouldEnd = false;
    if (!canImpersonate) shouldEnd = true;
    else if (!priorCanImpersonate) shouldEnd = true;
    else if (!isAdmin && hasRole(normalizeRoles((await getLatestProfileByUserId(ctx, row.targetUserId))?.roles), "admin")) shouldEnd = true;

    if (shouldEnd) {
      await ctx.db.patch(row._id, { active: false, endedAt: now });
      retired.push({ sessionId: String(row._id), targetUserId: row.targetUserId });
    }
  }

  return retired;
}

export async function resolveEffectiveUserId(ctx: any, actorUserId: string, requestedAsUserId?: string | null) {
  const active = await getActiveSessionByActor(ctx, actorUserId);

  if (!active) {
    // Previously this silently returned `actorUserId` even when the caller passed a
    // non-null `asUserId` that did not match them — a footgun that masked client
    // bugs and could bypass future role-gate refactors. Reject explicitly unless
    // the caller is naming their own user (a common no-op in shared UI plumbing).
    if (requestedAsUserId && requestedAsUserId !== actorUserId) {
      throw new Error("No impersonation session active");
    }
    return actorUserId;
  }

  // ILL-316: re-check the actor's CURRENT permission on every resolution. The
  // session row is not a capability; a demoted actor's session grants nothing.
  const { canImpersonate, isAdmin } = await getActorRoleState(ctx, actorUserId);
  if (!canImpersonate) {
    if (requestedAsUserId && requestedAsUserId !== actorUserId) {
      throw new Error("Forbidden: manager or admin role required");
    }
    return actorUserId;
  }

  if (requestedAsUserId && requestedAsUserId !== active.targetUserId) {
    throw new Error("Invalid impersonation target");
  }

  const targetProfile = await getLatestProfileByUserId(ctx, active.targetUserId);
  const targetRoles = normalizeRoles(targetProfile?.roles);
  if (!isAdmin && hasRole(targetRoles, "admin")) {
    throw new Error("Forbidden: managers cannot impersonate admins");
  }

  return active.targetUserId;
}

export const getImpersonationState = query({
  args: {},
  handler: async (ctx) => {
    try {
      const identity = await ctx.auth.getUserIdentity();
      if (!identity) return { canImpersonate: false, actorRoles: [], activeSession: null };

      const actorUserId = stableUserId(identity.subject);
      const { actorRoles, canImpersonate } = await getActorRoleState(ctx, actorUserId);
      const activeSession = await getActiveSessionByActor(ctx, actorUserId);

      return {
        canImpersonate,
        actorRoles,
        activeSession: canImpersonate ? activeSession : null,
      };
    } catch {
      // Never let impersonation state take down the dashboard.
      return { canImpersonate: false, actorRoles: [], activeSession: null };
    }
  },
});

export const startImpersonation = mutation({
  args: {
    targetUserId: v.string(),
    reason: v.optional(v.string()),
  },
  handler: async (ctx, { targetUserId, reason }) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");

    const actorUserId = stableUserId(identity.subject);
    const { canImpersonate, isAdmin } = await getActorRoleState(ctx, actorUserId);
    if (!canImpersonate) throw new Error("Forbidden: manager or admin role required");
    if (targetUserId === actorUserId) throw new Error("Cannot impersonate yourself");

    const targetProfile = await getLatestProfileByUserId(ctx, targetUserId);
    const targetRoles = normalizeRoles(targetProfile?.roles);
    if (!isAdmin && hasRole(targetRoles, "admin")) {
      throw new Error("Forbidden: managers cannot impersonate admins");
    }

    const existing = await listActiveSessionRows(ctx, actorUserId);

    const now = Date.now();
    for (const row of existing) {
      await ctx.db.patch(row._id, {
        active: false,
        endedAt: now,
      });
    }

    const sessionId = await ctx.db.insert("crystalImpersonationSessions", {
      actorUserId,
      targetUserId,
      reason,
      startedAt: now,
      endedAt: undefined,
      active: true,
      expiresAt: now + IMPERSONATION_SESSION_TTL_MS,
    });

    await audit(ctx, actorUserId, "impersonation_start", {
      targetUserId,
      reason: reason ?? null,
      sessionId,
    });

    return await ctx.db.get(sessionId);
  },
});

export const stopImpersonation = mutation({
  args: {},
  handler: async (ctx) => {
    const identity = await ctx.auth.getUserIdentity();
    if (!identity) throw new Error("Unauthenticated");
    const actorUserId = stableUserId(identity.subject);

    const rows = await listActiveSessionRows(ctx, actorUserId);
    const active = newestSession(rows);
    if (!active) return { stopped: false };

    const now = Date.now();
    for (const row of rows) {
      await ctx.db.patch(row._id, {
        active: false,
        endedAt: now,
      });
      await audit(ctx, actorUserId, "impersonation_stop", {
        targetUserId: row.targetUserId,
        sessionId: row._id,
        startedAt: row.startedAt,
        endedAt: now,
      });
    }

    return { stopped: true, sessionId: active._id };
  },
});
