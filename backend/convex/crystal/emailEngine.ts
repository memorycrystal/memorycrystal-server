import { internalAction, internalMutation, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import { v } from "convex/values";
import { ENGAGEMENT_TEMPLATE_SLUGS, DEFAULT_TEMPLATES, resolveEffectiveTemplate, unsubscribeUrl, withEngagementFooter } from "./emailDefaults";
import { logError } from "./crypto";

const ADMIN_EMAIL = "admin@memorycrystal.ai";

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/\"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function interpolate(template: string, variables: Record<string, string>): string {
  return template.replace(/\{\{(\w+)\}\}/g, (_, key) => variables[key] ?? "");
}

const SENDGRID_ENDPOINT = "https://api.sendgrid.com/v3/mail/send";

async function sendGridFailureReason(response: Response, userId: string): Promise<string> {
  let reason = "provider_error";
  try {
    const body = await response.clone().json() as { errors?: Array<{ code?: unknown; message?: unknown }> };
    const first = body.errors?.[0];
    const code = first?.code;
    const message = first?.message;
    const detail = typeof code === "string" && code.trim() ? code
      : typeof code === "number" ? String(code) : message;
    if ((typeof detail === "string" || typeof detail === "number") && String(detail).trim()) {
      reason = String(detail);
    }
  } catch {}
  const safe = await logError(new Error(reason), userId);
  return `SendGrid ${response.status}: ${safe.message}`.slice(0, 200);
}

// Internal query to resolve user email + name from the users table
export const resolveUserEmail = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    // userId is a Convex users table _id
    const user = await ctx.db.get(userId as any);
    if (!user) return null;
    const u = user as any;
    return {
      email: u.email as string | undefined,
      name: u.name as string | undefined,
    };
  },
});

// Internal mutation to log email sends
export const logEmailSend = internalMutation({
  args: {
    userId: v.string(),
    email: v.string(),
    templateSlug: v.string(),
    subject: v.string(),
    status: v.union(v.literal("sent"), v.literal("failed"), v.literal("skipped")),
    error: v.optional(v.string()),
  },
  handler: async (ctx, args) => {
    await ctx.db.insert("crystalEmailLog", {
      ...args,
      sentAt: Date.now(),
    });
  },
});

// Scheduling helper — usable from mutations and httpActions via ctx.runMutation
export const scheduleSendEmail = internalMutation({
  args: {
    userId: v.string(),
    templateSlug: v.string(),
    variables: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    await ctx.scheduler.runAfter(0, internal.crystal.emailEngine.sendTemplateEmail, args);
  },
});

/**
 * ILL-184: an optional delivery callback. Only a send that actually reaches
 * SendGrid with a 2xx invokes it — a "failed" or "skipped" log row never does.
 * Callers that treat "I sent the alert" as suppression state must key off this
 * callback, not off having scheduled the send.
 */
const onSentValidator = v.object({
  kind: v.literal("providerAlert"),
  userId: v.string(),
  failureClass: v.string(),
  // ILL-302 fence: row incarnation + scope + generation + scheduled attempt.
  // Legacy in-flight sends omit these and can only ever stamp legacy unscoped rows.
  stateId: v.optional(v.id("providerFailureState")),
  scopeKey: v.optional(v.string()),
  templateSlug: v.optional(v.string()),
  generation: v.optional(v.number()),
  attempt: v.optional(v.number()),
});

export const sendTemplateEmail = internalAction({
  args: {
    userId: v.string(),
    templateSlug: v.string(),
    variables: v.optional(v.any()),
    onSent: v.optional(onSentValidator),
  },
  handler: async (ctx, { userId, templateSlug, variables: rawVars, onSent }) => {
    const variables = (rawVars ?? {}) as Record<string, string>;

    // ILL-302: pre-send stale check. A provider alert whose incident has moved
    // on (newer generation, superseded attempt, already delivered, resolved,
    // or whose row incarnation was evicted) is skipped rather than sent. A
    // scoped send that cannot be bound to a row incarnation is treated as stale.
    const scoped = onSent?.kind === "providerAlert" && onSent.scopeKey !== undefined;
    const scopedFence =
      onSent?.kind === "providerAlert" &&
      onSent.scopeKey !== undefined &&
      onSent.stateId !== undefined &&
      onSent.templateSlug !== undefined &&
      onSent.generation !== undefined &&
      onSent.attempt !== undefined
        ? { stateId: onSent.stateId, scopeKey: onSent.scopeKey, templateSlug: onSent.templateSlug, generation: onSent.generation, attempt: onSent.attempt }
        : null;
    if (scoped && !scopedFence) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email: "",
        templateSlug,
        subject: "",
        status: "skipped",
        error: "Stale provider alert",
      });
      return;
    }
    if (scopedFence) {
      const current = await ctx.runQuery(internal.crystal.providerGateway.isProviderAlertCurrent, {
        userId,
        ...scopedFence,
      });
      if (!current) {
        await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
          userId,
          email: "",
          templateSlug,
          subject: "",
          status: "skipped",
          error: "Stale provider alert",
        });
        return;
      }
    }

    const engagement = ENGAGEMENT_TEMPLATE_SLUGS.has(templateSlug);
    if (engagement && await ctx.runQuery(internal.crystal.emailPreferences.isEngagementOptedOut, { userId })) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId, email: "", templateSlug, subject: "", status: "skipped", error: "unsubscribed",
      });
      return;
    }
    const unsubscribeToken = engagement
      ? await ctx.runMutation(internal.crystal.emailPreferences.getOrCreateUnsubscribeToken, { userId })
      : undefined;

    // Resolve user email
    const userInfo = await ctx.runQuery(internal.crystal.emailEngine.resolveUserEmail, { userId });
    if (!userInfo?.email) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email: "",
        templateSlug,
        subject: "",
        status: "skipped",
        error: "No email found for user",
      });
      return;
    }

    const email = userInfo.email;
    const name = variables.name ?? userInfo.name ?? email.split("@")[0];
    const mergedVars: Record<string, string> = { name, email, ...variables, ...(unsubscribeToken ? { unsubscribeToken } : {}) };
    // C-6: Explicit allowlist for HTML variables — only these bypass escaping
    const ALLOWED_HTML_VARS = new Set(["ideaSummaries_html"]);
    const htmlVars = Object.fromEntries(
      Object.entries(mergedVars).map(([key, value]) => [
        key,
        ALLOWED_HTML_VARS.has(key) ? String(value) : escapeHtml(String(value)),
      ])
    ) as Record<string, string>;

    // Look up template from DB, fall back to defaults
    const dbTemplate = await ctx.runQuery(
      internal.crystal.emailTemplates.getTemplateBySlugInternal,
      { slug: templateSlug }
    );

    const defaultTemplate = DEFAULT_TEMPLATES[templateSlug];

    if (!dbTemplate && !defaultTemplate) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject: "",
        status: "skipped",
        error: `Template not found: ${templateSlug}`,
      });
      return;
    }

    // Use DB template if it exists; check enabled flag. A saved row that is
    // byte-identical to a previous shipped default is rendered with the current
    // default wording (ILL-302) — its enabled flag is still honoured and the
    // stored row is never rewritten.
    const effective = resolveEffectiveTemplate(templateSlug, dbTemplate ?? null);
    if (!effective) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject: "",
        status: "skipped",
        error: `Template not found: ${templateSlug}`,
      });
      return;
    }
    if (dbTemplate && !effective.enabled) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject: interpolate(effective.subject, mergedVars),
        status: "skipped",
        error: "Template disabled",
      });
      return;
    }

    const template = {
      subject: effective.subject,
      htmlBody: effective.htmlBody,
      textBody: effective.textBody,
    };

    const subject = interpolate(template.subject, mergedVars);
    let htmlBody = interpolate(template.htmlBody, htmlVars);
    let textBody = interpolate(template.textBody, mergedVars);
    if (unsubscribeToken) {
      // Saved DB templates can predate the token footer, so inject it at send time.
      ({ htmlBody, textBody } = withEngagementFooter(htmlBody, textBody, unsubscribeToken));
    }

    // ILL-184: honour the same CRYSTAL_EMAIL_DRY_RUN gate as the rest of the
    // mail path (convex/email.ts, seed.ts). With dry-run enabled the rendered
    // body is recorded in crystalDryRunEmails and no real mail is sent, so
    // alert templates can be inspected manually before production.
    if (process.env.CRYSTAL_EMAIL_DRY_RUN === "1") {
      console.log(`[emailEngine:dry-run] ${templateSlug} result=skipped`);
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject,
        status: "skipped",
        error: "dry-run",
      });
      await ctx.runMutation(internal.crystal.seed.logDryRunEmail, {
        to: email,
        subject,
        body: textBody,
        createdAt: Date.now(),
      }).catch(() => {});
      return;
    }

    // Send via SendGrid
    const apiKey = process.env.SENDGRID_API_KEY;
    if (!apiKey) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject,
        status: "failed",
        error: "Missing SENDGRID_API_KEY",
      });
      return;
    }

    const headers: Record<string, string> = {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    };

    const customArgs = unsubscribeToken
      ? {
          headers: {
            "List-Unsubscribe": `<${unsubscribeUrl(unsubscribeToken)}>`,
            "List-Unsubscribe-Post": "List-Unsubscribe=One-Click",
          },
        }
      : {};

    const payload = {
      personalizations: [{ to: [{ email }] }],
      from: { email: "noreply@memorycrystal.ai", name: "Memory Crystal" },
      subject,
      content: [
        { type: "text/plain", value: textBody },
        { type: "text/html", value: htmlBody },
      ],
      ...customArgs,
    };

    const sendAttempt = async (attempt: number) => {
      console.log(`[emailEngine] template=${templateSlug} result=send_attempt_${attempt}`);
      const response = await fetch(SENDGRID_ENDPOINT, {
        method: "POST",
        headers,
        body: JSON.stringify(payload),
      });
      console.log(`[emailEngine] template=${templateSlug} result=${response.status}`);
      return response;
    };

    let delivered = false;
    try {
      let response = await sendAttempt(1);

      if (!response.ok && response.status >= 500) {
        console.warn(`[emailEngine] SendGrid attempt 1 failed ${response.status} for ${templateSlug}: provider_error`);
        await new Promise((resolve) => setTimeout(resolve, 1000));
        response = await sendAttempt(2);
      }

      if (!response.ok) {
        await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
          userId,
          email,
          templateSlug,
          subject,
          status: "failed",
          error: await sendGridFailureReason(response, userId),
        });
        return;
      }

      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject,
        status: "sent",
      });
      delivered = true;
    } catch (err: any) {
      await ctx.runMutation(internal.crystal.emailEngine.logEmailSend, {
        userId,
        email,
        templateSlug,
        subject,
        status: "failed",
        error: String((await logError(err, userId)).message ?? "Unknown error").slice(0, 200),
      });
    }

    // Delivery confirmed — and only here. Every other exit from this action
    // (no address, missing or disabled template, dry run, missing SendGrid key,
    // non-2xx after retry, thrown error) returns before this point, so the
    // caller's state keeps saying the alert has not been delivered yet.
    if (delivered && onSent?.kind === "providerAlert") {
      await ctx.runMutation(internal.crystal.providerGateway.confirmProviderAlertSent, {
        userId: onSent.userId,
        failureClass: onSent.failureClass,
        sentAt: Date.now(),
        stateId: onSent.stateId,
        scopeKey: onSent.scopeKey,
        templateSlug: onSent.templateSlug,
        generation: onSent.generation,
        attempt: onSent.attempt,
      });
    }
  },
});

// ── Admin Notification Emails ──────────────────────────────────────────────

export const scheduleSendAdminNotification = internalMutation({
  args: {
    eventType: v.string(),
    userEmail: v.string(),
    userName: v.optional(v.string()),
    details: v.optional(v.any()),
  },
  handler: async (ctx, args) => {
    await ctx.scheduler.runAfter(0, internal.crystal.emailEngine.sendAdminNotificationEmail, args);
  },
});

export const sendAdminNotificationEmail = internalAction({
  args: {
    eventType: v.string(),
    userEmail: v.string(),
    userName: v.optional(v.string()),
    details: v.optional(v.any()),
  },
  handler: async (_ctx, { eventType, userEmail, userName, details: rawDetails }) => {
    const details = (rawDetails ?? {}) as Record<string, string>;
    const timestamp = new Date().toISOString();
    const displayName = userName ?? userEmail.split("@")[0];

    // Build subject
    let subject: string;
    switch (eventType) {
      case "new_signup":
        subject = `[MC Admin] New signup: ${userEmail}`;
        break;
      case "subscription_created":
        subject = `[MC Admin] Subscription created: ${userEmail} (${details.plan ?? "unknown"})`;
        break;
      case "plan_upgraded":
        subject = `[MC Admin] Plan upgraded: ${userEmail} (${details.oldPlan ?? "?"} -> ${details.newPlan ?? "?"})`;
        break;
      case "plan_downgraded":
        subject = `[MC Admin] Plan downgraded: ${userEmail} (${details.oldPlan ?? "?"} -> ${details.newPlan ?? "?"})`;
        break;
      case "subscription_canceled":
        subject = `[MC Admin] Subscription canceled: ${userEmail} (${details.plan ?? "unknown"})`;
        break;
      default:
        subject = `[MC Admin] ${eventType}: ${userEmail}`;
    }

    // Build detail rows
    const detailRows = Object.entries(details)
      .map(([k, val]) => `<tr><td style="color:#7A9AB5;padding:4px 12px 4px 0;font-size:13px;">${escapeHtml(k)}</td><td style="color:#E8F0F8;font-size:13px;">${escapeHtml(String(val))}</td></tr>`)
      .join("");

    const htmlBody = `<!DOCTYPE html>
<html><head><meta charset="utf-8"></head>
<body style="margin:0;padding:20px;background:#1C272F;font-family:'Courier New',monospace;color:#E8F0F8;">
  <h2 style="color:#4CC1E9;margin:0 0 16px;">${escapeHtml(eventType.replace(/_/g, " ").toUpperCase())}</h2>
  <table style="border-collapse:collapse;">
    <tr><td style="color:#7A9AB5;padding:4px 12px 4px 0;font-size:13px;">User Email</td><td style="font-size:13px;">${escapeHtml(userEmail)}</td></tr>
    <tr><td style="color:#7A9AB5;padding:4px 12px 4px 0;font-size:13px;">User Name</td><td style="font-size:13px;">${escapeHtml(displayName)}</td></tr>
    <tr><td style="color:#7A9AB5;padding:4px 12px 4px 0;font-size:13px;">Timestamp</td><td style="font-size:13px;">${timestamp}</td></tr>
    ${detailRows}
  </table>
</body></html>`;

    const textBody = [
      `${eventType.replace(/_/g, " ").toUpperCase()}`,
      `User: ${displayName} <${userEmail}>`,
      `Time: ${timestamp}`,
      ...Object.entries(details).map(([k, val]) => `${k}: ${val}`),
    ].join("\n");

    await sendAdminEmail({ eventType, subject, textBody, htmlBody });
  },
});

/** Send to the admin address; true means SendGrid accepted the message. */
export async function sendAdminEmail({ eventType, subject, textBody, htmlBody }: {
  eventType: string;
  subject: string;
  textBody: string;
  htmlBody?: string;
}): Promise<boolean> {
  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) {
    console.error("[emailEngine] Cannot send admin notification: missing SENDGRID_API_KEY");
    return false;
  }

  try {
    const response = await fetch(SENDGRID_ENDPOINT, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        personalizations: [{ to: [{ email: ADMIN_EMAIL }] }],
        from: { email: "noreply@memorycrystal.ai", name: "Memory Crystal" },
        subject,
        content: [
          { type: "text/plain", value: textBody },
          ...(htmlBody === undefined ? [] : [{ type: "text/html", value: htmlBody }]),
        ],
      }),
    });

    if (!response.ok) {
      console.error(`[emailEngine] Admin notification failed ${response.status}: provider_error`);
    } else {
      console.log(`[emailEngine] Admin notification sent: ${eventType} result=sent`);
      return true;
    }
  } catch (err: any) {
    console.error("[emailEngine] Admin notification error", await logError(err));
  }
  return false;
}
