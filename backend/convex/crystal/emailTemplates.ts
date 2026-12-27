import { internalMutation, internalQuery, mutation, query } from "../_generated/server";
import { v } from "convex/values";
import { stableUserId } from "./auth";
import { canPerformWriteActions } from "./permissions";
import { DEFAULT_TEMPLATES } from "./emailDefaults";

async function requireAdmin(ctx: any): Promise<{ userId: string }> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthenticated");
  const userId = stableUserId(identity.subject);
  const profile = await ctx.db
    .query("crystalUserProfiles")
    .withIndex("by_user", (q: any) => q.eq("userId", userId))
    .first();
  if (!canPerformWriteActions(profile?.roles)) {
    throw new Error("Forbidden: requires admin or manager role");
  }
  return { userId };
}

export const listTemplates = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return await ctx.db.query("crystalEmailTemplates").collect();
  },
});

export const getTemplateBySlug = query({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    await requireAdmin(ctx);
    return await ctx.db
      .query("crystalEmailTemplates")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
  },
});

export const upsertTemplate = mutation({
  args: {
    slug: v.string(),
    subject: v.string(),
    htmlBody: v.string(),
    textBody: v.string(),
    enabled: v.boolean(),
  },
  handler: async (ctx, { slug, subject, htmlBody, textBody, enabled }) => {
    const { userId } = await requireAdmin(ctx);
    const existing = await ctx.db
      .query("crystalEmailTemplates")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    const now = Date.now();
    if (existing) {
      await ctx.db.patch(existing._id, { subject, htmlBody, textBody, enabled, updatedAt: now, updatedBy: userId });
      return existing._id;
    }
    return await ctx.db.insert("crystalEmailTemplates", {
      slug, subject, htmlBody, textBody, enabled, updatedAt: now, updatedBy: userId,
    });
  },
});

export const toggleTemplateEnabled = mutation({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    const { userId } = await requireAdmin(ctx);
    const template = await ctx.db
      .query("crystalEmailTemplates")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
    if (!template) throw new Error(`Template not found: ${slug}`);
    await ctx.db.patch(template._id, {
      enabled: !template.enabled,
      updatedAt: Date.now(),
      updatedBy: userId,
    });
    return { slug, enabled: !template.enabled };
  },
});

export const getTemplateBySlugInternal = internalQuery({
  args: { slug: v.string() },
  handler: async (ctx, { slug }) => {
    return await ctx.db
      .query("crystalEmailTemplates")
      .withIndex("by_slug", (q) => q.eq("slug", slug))
      .first();
  },
});

export const seedDefaultTemplates = internalMutation({
  args: {},
  handler: async (ctx) => {
    let inserted = 0;
    for (const [slug, template] of Object.entries(DEFAULT_TEMPLATES)) {
      const existing = await ctx.db
        .query("crystalEmailTemplates")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .first();
      if (!existing) {
        await ctx.db.insert("crystalEmailTemplates", {
          slug,
          subject: template.subject,
          htmlBody: template.htmlBody,
          textBody: template.textBody,
          enabled: true,
          updatedAt: Date.now(),
          updatedBy: "system",
        });
        inserted++;
      }
    }
    return { inserted, total: Object.keys(DEFAULT_TEMPLATES).length };
  },
});

export const seedDefaultTemplatesAdmin = mutation({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    let inserted = 0;
    for (const [slug, template] of Object.entries(DEFAULT_TEMPLATES)) {
      const existing = await ctx.db
        .query("crystalEmailTemplates")
        .withIndex("by_slug", (q) => q.eq("slug", slug))
        .first();
      if (!existing) {
        await ctx.db.insert("crystalEmailTemplates", {
          slug,
          subject: template.subject,
          htmlBody: template.htmlBody,
          textBody: template.textBody,
          enabled: true,
          updatedAt: Date.now(),
          updatedBy: "system",
        });
        inserted++;
      }
    }
    return { inserted, total: Object.keys(DEFAULT_TEMPLATES).length };
  },
});

export const listEmailLogs = query({
  args: {
    templateSlug: v.optional(v.string()),
    status: v.optional(v.union(v.literal("sent"), v.literal("failed"), v.literal("skipped"))),
    cursor: v.optional(v.union(v.string(), v.null())),
    limit: v.optional(v.number()),
  },
  handler: async (ctx, { templateSlug, status, cursor, limit: rawLimit }) => {
    await requireAdmin(ctx);
    const limit = Math.min(Math.max(rawLimit ?? 50, 1), 100);
    const ordered = templateSlug
      ? ctx.db
          .query("crystalEmailLog")
          .withIndex("by_template_slug", (idx) => idx.eq("templateSlug", templateSlug))
          .order("desc")
      : ctx.db.query("crystalEmailLog").withIndex("by_sent_at").order("desc");
    // Convex allows one paginated query per call (ILL-358), so a status filter
    // runs inside that query. A filtered page can hold fewer than `limit` logs;
    // the client follows nextCursor for the rest.
    const result = await (status ? ordered.filter((q) => q.eq(q.field("status"), status)) : ordered).paginate({
      numItems: limit,
      cursor: cursor ?? null,
    });
    return { logs: result.page, nextCursor: result.isDone ? undefined : result.continueCursor };
  },
});
