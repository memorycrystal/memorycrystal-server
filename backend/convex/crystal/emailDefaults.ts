import { MESSAGE_RETENTION_LABEL, TIER_LIMITS, formatLimit } from "../../shared/tierLimits";

export const ENGAGEMENT_TEMPLATE_SLUGS = new Set([
  "onboarding-nudge",
  "usage-warning-80",
  "usage-warning-95",
  "reengagement-7day",
]);

export type EmailTemplateDefault = {
  subject: string;
  htmlBody: string;
  textBody: string;
  variables: string[];
};

const DASHBOARD_URL = "https://memorycrystal.ai/dashboard";
const BILLING_URL = "https://memorycrystal.ai/dashboard/billing";
const DOCS_URL = "https://memorycrystal.ai/docs";
const INSTALL_URL = "https://memorycrystal.ai/dashboard/get-started";
const PRICING_URL = "https://memorycrystal.ai/pricing";
const OPENROUTER_CREDITS_URL = "https://openrouter.ai/credits";

function wrap(title: string, bodyHtml: string, footerExtra?: string): string {
  return `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
</head>
<body style="margin:0;padding:0;background:#0d1820;font-family:'Courier New',monospace;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d1820;min-height:100vh;">
    <tr><td align="center" style="padding:40px 20px;">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#0f1e29;border:1px solid rgba(255,255,255,0.1);max-width:480px;width:100%;">
        <tr><td style="padding:40px 40px 24px;">
          <table cellpadding="0" cellspacing="0">
            <tr>
              <td style="color:#4CC1E9;font-size:24px;letter-spacing:2px;font-family:'Courier New',monospace;font-weight:bold;">
                &#9672; MEMORY CRYSTAL
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 40px 32px;">
          ${bodyHtml}
        </td></tr>
        <tr><td style="padding:24px 40px;border-top:1px solid rgba(255,255,255,0.07);">
          <p style="color:rgba(255,255,255,0.3);font-size:12px;margin:0;">
            Memory Crystal &middot; Persistent memory for your AI agents &middot; <a href="https://memorycrystal.ai" style="color:#2180D6;text-decoration:none;">memorycrystal.ai</a>
          </p>
          ${footerExtra ?? ""}
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;
}

function heading(text: string): string {
  return `<p style="color:#E8F0F8;font-size:18px;font-weight:bold;margin:0 0 16px;line-height:1.4;">${text}</p>`;
}

function para(text: string): string {
  return `<p style="color:rgba(255,255,255,0.85);font-size:14px;line-height:1.7;margin:0 0 16px;">${text}</p>`;
}

function cta(url: string, label: string): string {
  return `<div style="margin:24px 0;">
  <a href="${url}" style="display:inline-block;background:#2180D6;color:#E8F0F8;padding:12px 28px;font-family:'Courier New',monospace;font-size:14px;font-weight:bold;text-decoration:none;letter-spacing:1px;">${label}</a>
</div>`;
}

function muted(text: string): string {
  return `<p style="color:rgba(255,255,255,0.5);font-size:13px;line-height:1.6;margin:0 0 8px;">${text}</p>`;
}

function codeBlock(text: string): string {
  return `<div style="background:#0d1820;border:1px solid #2180D6;padding:16px;margin:16px 0;">
  <code style="font-family:'Courier New',monospace;font-size:13px;color:#4CC1E9;">${text}</code>
</div>`;
}

function tierInfo(plan: string): string {
  const key = plan.toLowerCase() as keyof typeof TIER_LIMITS;
  const limits = TIER_LIMITS[key] ?? TIER_LIMITS.free;
  return `Memories: ${formatLimit(limits.memories)} | Messages: ${formatLimit(limits.stmMessages)} | Retention: ${MESSAGE_RETENTION_LABEL}`;
}

export function unsubscribeUrl(token: string): string {
  return `https://convex.memorycrystal.ai/api/email/unsubscribe?token=${token}`;
}

export function engagementFooter(token: string): { html: string; text: string } {
  const url = unsubscribeUrl(token);
  const label = "Unsubscribe from these emails";
  return {
    html: `<a href="${url}" style="display:block;font-size:11px;margin:8px 0 0;color:#2180D6;text-decoration:underline;">${label}</a>`,
    text: `${label}: ${url}`,
  };
}

const legacyUnsubscribeLink = /<a href="https:\/\/memorycrystal\.ai\/(?:dashboard\/settings|unsubscribe\?token=[^"]*)"[^>]*>Unsubscribe from (?:engagement|these) emails<\/a>/g;

export function withEngagementFooter(htmlBody: string, textBody: string, token: string) {
  const url = unsubscribeUrl(token);
  const footer = engagementFooter(token);
  htmlBody = htmlBody.replace(legacyUnsubscribeLink, footer.html);
  if (!htmlBody.includes(url)) {
    htmlBody = htmlBody.includes("</body>") ? htmlBody.replace("</body>", `${footer.html}</body>`) : htmlBody + footer.html;
  }
  if (!textBody.includes(url)) textBody += `\n\n${footer.text}`;
  return { htmlBody, textBody };
}

const unsubFooter = engagementFooter("{{unsubscribeToken}}").html;
const accountFooter = '<a href="https://memorycrystal.ai/settings" style="display:block;font-size:11px;margin:8px 0 0;color:#2180D6;">Manage your account in Settings</a>';

export const DEFAULT_TEMPLATES: Record<string, EmailTemplateDefault> = {
  welcome: {
    subject: "Welcome to Memory Crystal, {{name}}",
    htmlBody: wrap(
      "Welcome to Memory Crystal",
      `${heading("Welcome aboard, {{name}}.")}
      ${para("Your account is ready. Memory Crystal gives your AI agents persistent memory — so every conversation builds on the last.")}
      ${para("<strong>Get started in 3 steps:</strong>")}
      ${para("1. Install the plugin:")}
      ${codeBlock("curl -fsSL https://memorycrystal.ai/install.sh | sh")}
      ${para(`2. <a href="${INSTALL_URL}" style="color:#4CC1E9;text-decoration:none;">Connect your AI agent</a> in the dashboard`)}
      ${para(`3. <a href="${DASHBOARD_URL}/settings" style="color:#4CC1E9;text-decoration:none;">Create an API key</a> to start capturing memories`)}
      ${cta(DASHBOARD_URL, "OPEN DASHBOARD")}
      ${muted(`Questions? Check the <a href="${DOCS_URL}" style="color:#2180D6;text-decoration:none;">docs</a> or reply to this email.`)}`
    ),
    textBody: `Welcome to Memory Crystal, {{name}}!

Your account is ready. Memory Crystal gives your AI agents persistent memory — so every conversation builds on the last.

Get started in 3 steps:

1. Install the plugin:
   curl -fsSL https://memorycrystal.ai/install.sh | sh

2. Connect your AI agent: ${INSTALL_URL}

3. Create an API key: ${DASHBOARD_URL}/settings

Open Dashboard: ${DASHBOARD_URL}

Questions? Check the docs: ${DOCS_URL}`,
    variables: ["name", "email"],
  },

  "subscription-confirmed": {
    subject: "You're on {{planName}} — here's what you get",
    htmlBody: wrap(
      "Subscription Confirmed",
      `${heading("You're on {{planName}}, {{name}}.")}
      ${para("Your subscription is confirmed. Here's what your plan includes:")}
      <div style="background:#0d1820;border:1px solid rgba(255,255,255,0.1);padding:16px;margin:16px 0;">
        <p style="color:#4CC1E9;font-size:14px;margin:0 0 8px;font-weight:bold;">{{planName}} Plan</p>
        <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:0;line-height:1.8;">
          Memories: {{memoriesLimit}}<br>
          Messages: {{messagesLimit}}<br>
          Retention: {{retentionDays}}
        </p>
      </div>
      ${cta(BILLING_URL, "MANAGE BILLING")}
      ${muted("Thank you for supporting Memory Crystal.")}`
    ),
    textBody: `You're on {{planName}}, {{name}}.

Your subscription is confirmed. Here's what your plan includes:

{{planName}} Plan
- Memories: {{memoriesLimit}}
- Messages: {{messagesLimit}}
- Retention: {{retentionDays}}

Manage billing: ${BILLING_URL}

Thank you for supporting Memory Crystal.`,
    variables: ["name", "planName", "memoriesLimit", "messagesLimit", "retentionDays"],
  },

  "plan-upgraded": {
    subject: "Upgrade confirmed — you're now on {{newPlan}}",
    htmlBody: wrap(
      "Plan Upgraded",
      `${heading("You've upgraded, {{name}}.")}
      ${para("Your plan has been changed from <strong>{{oldPlan}}</strong> to <strong>{{newPlan}}</strong>.")}
      ${para("Your new limits are now active:")}
      <div style="background:#0d1820;border:1px solid rgba(255,255,255,0.1);padding:16px;margin:16px 0;">
        <p style="color:#4CC1E9;font-size:13px;margin:0;">{{newLimits}}</p>
      </div>
      ${cta(DASHBOARD_URL, "OPEN DASHBOARD")}`
    ),
    textBody: `You've upgraded, {{name}}.

Your plan has been changed from {{oldPlan}} to {{newPlan}}.

Your new limits: {{newLimits}}

Open Dashboard: ${DASHBOARD_URL}`,
    variables: ["name", "oldPlan", "newPlan", "newLimits"],
  },

  "plan-downgraded": {
    subject: "Plan change confirmed — now on {{newPlan}}",
    htmlBody: wrap(
      "Plan Changed",
      `${heading("Plan change confirmed, {{name}}.")}
      ${para("Your plan has been changed from <strong>{{oldPlan}}</strong> to <strong>{{newPlan}}</strong>.")}
      ${para("The change takes effect on <strong>{{effectiveDate}}</strong>. Until then, you keep your current limits.")}
      ${cta(BILLING_URL, "MANAGE BILLING")}
      ${muted("If this wasn't intentional, you can upgrade again anytime.")}`
    ),
    textBody: `Plan change confirmed, {{name}}.

Your plan has been changed from {{oldPlan}} to {{newPlan}}.

The change takes effect on {{effectiveDate}}. Until then, you keep your current limits.

Manage billing: ${BILLING_URL}`,
    variables: ["name", "oldPlan", "newPlan", "effectiveDate"],
  },

  "subscription-canceled": {
    subject: "Your Memory Crystal subscription has been canceled",
    htmlBody: wrap(
      "Subscription Canceled",
      `${heading("We're sorry to see you go, {{name}}.")}
      ${para("Your <strong>{{planName}}</strong> subscription has been canceled. You'll keep full access until <strong>{{accessUntil}}</strong>.")}
      ${para("After that, your account will revert to the Free tier. Your memories are safe — they'll still be there if you come back.")}
      ${cta(PRICING_URL, "RESUBSCRIBE")}
      ${muted("Changed your mind? You can resubscribe anytime to pick up where you left off.")}`
    ),
    textBody: `We're sorry to see you go, {{name}}.

Your {{planName}} subscription has been canceled. You'll keep full access until {{accessUntil}}.

After that, your account will revert to the Free tier. Your memories are safe — they'll still be there if you come back.

Resubscribe: ${PRICING_URL}`,
    variables: ["name", "planName", "accessUntil"],
  },

  "trial-ending-3day": {
    subject: "Your {{planName}} trial ends in 3 days",
    htmlBody: wrap(
      "Trial Ending Soon",
      `${heading("Heads up, {{name}} — 3 days left.")}
      ${para("Your <strong>{{planName}}</strong> trial ends on <strong>{{expiryDate}}</strong>. Subscribe now to keep your expanded limits and avoid reverting to Free tier.")}
      ${cta(PRICING_URL, "SUBSCRIBE NOW")}
      ${muted("After the trial, your memories are safe but new captures will be limited to the Free tier.")}`,
      accountFooter
    ),
    textBody: `Heads up, {{name}} — your {{planName}} trial ends in 3 days ({{expiryDate}}).

Subscribe now to keep your expanded limits: ${PRICING_URL}

After the trial, your memories are safe but new captures will be limited to the Free tier.`,
    variables: ["name", "planName", "expiryDate"],
  },

  "trial-ending-1day": {
    subject: "Last day of your {{planName}} trial",
    htmlBody: wrap(
      "Trial Ending Tomorrow",
      `${heading("Last chance, {{name}}.")}
      ${para("Your <strong>{{planName}}</strong> trial ends <strong>tomorrow</strong> ({{expiryDate}}). Don't lose access to your expanded memory limits.")}
      ${cta(PRICING_URL, "SUBSCRIBE NOW")}
      ${muted("Your existing memories are always safe. Subscribing keeps your full limits active.")}`,
      accountFooter
    ),
    textBody: `Last chance, {{name}} — your {{planName}} trial ends tomorrow ({{expiryDate}}).

Subscribe now: ${PRICING_URL}

Your existing memories are always safe. Subscribing keeps your full limits active.`,
    variables: ["name", "planName", "expiryDate"],
  },

  "trial-expired": {
    subject: "Your {{planName}} trial has ended",
    htmlBody: wrap(
      "Trial Ended",
      `${heading("Your trial has ended, {{name}}.")}
      ${para("Your <strong>{{planName}}</strong> trial is over. Your account is now on the Free tier.")}
      <div style="background:#0d1820;border:1px solid rgba(255,255,255,0.1);padding:16px;margin:16px 0;">
        <p style="color:rgba(255,255,255,0.7);font-size:13px;margin:0;line-height:1.8;">
          Free tier: ${tierInfo("free")}
        </p>
      </div>
      ${para("Your memories are safe — nothing was deleted. Subscribe to restore your full limits.")}
      ${cta(PRICING_URL, "VIEW PLANS")}`,
      accountFooter
    ),
    textBody: `Your trial has ended, {{name}}.

Your {{planName}} trial is over. Your account is now on the Free tier.

Free tier: ${tierInfo("free")}

Your memories are safe — nothing was deleted. Subscribe to restore your full limits.

View plans: ${PRICING_URL}`,
    variables: ["name", "planName"],
  },

  "onboarding-nudge": {
    subject: "Need help getting started with Memory Crystal?",
    htmlBody: wrap(
      "Getting Started",
      `${heading("Hey {{name}}, need a hand?")}
      ${para("We noticed you haven't connected an AI agent yet. Here's a quick setup guide to get your first memories flowing:")}
      ${para("1. Install the plugin:")}
      ${codeBlock("curl -fsSL https://memorycrystal.ai/install.sh | sh")}
      ${para(`2. Follow the <a href="${DOCS_URL}" style="color:#4CC1E9;text-decoration:none;">quickstart guide</a>`)}
      ${cta(INSTALL_URL, "GET STARTED")}
      ${muted("Once connected, your AI agent will start building persistent memory automatically.")}`,
      unsubFooter
    ),
    textBody: `Hey {{name}}, need a hand?

We noticed you haven't connected an AI agent yet. Here's how to get started:

1. Install: curl -fsSL https://memorycrystal.ai/install.sh | sh
2. Follow the quickstart: ${DOCS_URL}

Get started: ${INSTALL_URL}`,
    variables: ["unsubscribeToken", "name"],
  },

  "usage-warning-80": {
    subject: "You're at 80% of your memory limit",
    htmlBody: wrap(
      "Usage Warning",
      `${heading("Approaching your limit, {{name}}.")}
      ${para("You've used <strong>{{used}}</strong> of your <strong>{{limit}}</strong> memory slots on the <strong>{{planName}}</strong> plan.")}
      ${para("Once you hit the limit, new memory captures will be rejected. Consider upgrading to keep your memories flowing.")}
      ${cta(PRICING_URL, "UPGRADE NOW")}`,
      unsubFooter
    ),
    textBody: `Approaching your limit, {{name}}.

You've used {{used}} of {{limit}} memories on the {{planName}} plan.

Once you hit the limit, new captures will be rejected. Consider upgrading.

Upgrade: ${PRICING_URL}`,
    variables: ["unsubscribeToken", "name", "used", "limit", "planName"],
  },

  "usage-warning-95": {
    subject: "Almost at capacity — {{used}}/{{limit}} memories used",
    htmlBody: wrap(
      "Almost at Capacity",
      `${heading("Almost full, {{name}}.")}
      ${para("You've used <strong>{{used}}</strong> of <strong>{{limit}}</strong> memories on the <strong>{{planName}}</strong> plan. New memories will be <strong>rejected</strong> once you hit the limit.")}
      ${cta(PRICING_URL, "UPGRADE NOW")}
      ${muted("Upgrading takes effect immediately — no memories lost.")}`,
      unsubFooter
    ),
    textBody: `Almost full, {{name}}.

You've used {{used}} of {{limit}} memories on the {{planName}} plan. New memories will be rejected once you hit the limit.

Upgrade now: ${PRICING_URL}`,
    variables: ["unsubscribeToken", "name", "used", "limit", "planName"],
  },

  "reengagement-7day": {
    subject: "Your {{memoriesCount}} memories are waiting",
    htmlBody: wrap(
      "We Miss You",
      `${heading("It's been a while, {{name}}.")}
      ${para("Your <strong>{{memoriesCount}}</strong> memories are still here, ready to power your next conversation. Connect your AI agent and pick up where you left off.")}
      ${cta(DASHBOARD_URL, "OPEN DASHBOARD")}
      ${muted("Memory Crystal works best when it's always connected — your AI gets smarter with every session.")}`,
      unsubFooter
    ),
    textBody: `It's been a while, {{name}}.

Your {{memoriesCount}} memories are still here, ready to power your next conversation.

Open Dashboard: ${DASHBOARD_URL}`,
    variables: ["unsubscribeToken", "name", "memoriesCount"],
  },
  "idea-digest": {
    subject: "{{subject}}",
    htmlBody: wrap(
      "Your Memory Discovered Something",
      `${heading("{{name}}, your memory found something.")}
      ${para("While you were away, your organic memory engine surfaced <strong>{{ideaCount}}</strong> discovery(s) from your stored memories.")}
      <table width="100%" cellpadding="0" cellspacing="0">
        {{ideaSummaries_html}}
      </table>
      ${cta("{{dashboardUrl}}", "VIEW IDEAS")}
      ${muted("Ideas are generated by your organic pulse engine analyzing patterns across your memories.")}`
    ),
    textBody: `{{name}}, your memory found something.

Your organic memory engine surfaced {{ideaCount}} discovery(s).

View Ideas: {{dashboardUrl}}`,
    variables: ["name", "subject", "ideaCount", "ideaSummaries_html", "dashboardUrl"],
  },

  // ── OpenRouter provider alerts (ILL-184, ILL-302) ───────────────────────
  // Sent when a user's own OpenRouter credential fails for a specific request
  // scope (operation + endpoint + model + key). Bodies must never render a key
  // (AC9): only {{keyLast4}} is ever included, never a prefix. Wording must
  // describe observed requests only — never assert that all memory updates or
  // nightly processing stopped or resumed (ILL-302). {{scopeSummary}} is a
  // pre-sanitised "Affected request: …" line, or empty when unknown.
  "openrouter-out-of-credit": {
    subject: "Action needed: your OpenRouter account is out of credit",
    htmlBody: wrap(
      "OpenRouter Out of Credit",
      `${heading("Your OpenRouter account is out of credit, {{name}}.")}
      ${para("Memory Crystal uses your own OpenRouter key for memory capture, recall, and the nightly Reflection Cycle. OpenRouter rejected a request with that key because its credit balance is empty.")}
      ${para("Top up your account, or turn on <strong>Enable auto top up</strong> so credit refills automatically:")}
      ${cta(OPENROUTER_CREDITS_URL, "FIX OPENROUTER CREDIT")}
      ${muted(`Key ending in {{keyLast4}} is affected. {{scopeSummary}}`)}
      ${muted("Requests for the affected operation will keep failing until credit is restored. This does not by itself establish that every memory update or scheduled job has stopped.")}`
    ),
    textBody: `Your OpenRouter account is out of credit, {{name}}.

Memory Crystal uses your own OpenRouter key for memory capture, recall, and the nightly Reflection Cycle. OpenRouter rejected a request with that key because its credit balance is empty.

Top up your account, or turn on "Enable auto top up" so credit refills automatically:
${OPENROUTER_CREDITS_URL}

Key ending in {{keyLast4}} is affected. {{scopeSummary}}

Requests for the affected operation will keep failing until credit is restored. This does not by itself establish that every memory update or scheduled job has stopped.`,
    variables: ["name", "keyLast4", "scopeSummary", "operation", "model"],
  },

  "openrouter-key-revoked": {
    subject: "Action needed: your OpenRouter key is no longer accepted",
    htmlBody: wrap(
      "OpenRouter Key Revoked",
      `${heading("Your OpenRouter key was rejected, {{name}}.")}
      ${para("Memory Crystal could not authenticate a request with the OpenRouter key ending in <strong>{{keyLast4}}</strong>. The key may have been revoked, rotated, or deleted on OpenRouter's side.")}
      ${para(`Generate a new key at <a href="https://openrouter.ai/keys" style="color:#4CC1E9;text-decoration:none;">openrouter.ai/keys</a>, then replace it in your Memory Crystal settings:`) }
      ${cta(`${DASHBOARD_URL}/settings`, "UPDATE OPENROUTER KEY")}
      ${muted("{{scopeSummary}}")}
      ${muted("Requests for the affected operation will keep failing until a working key is added. This does not by itself establish that every memory update or scheduled job has stopped.")}`
    ),
    textBody: `Your OpenRouter key was rejected, {{name}}.

Memory Crystal could not authenticate a request with the OpenRouter key ending in {{keyLast4}}. The key may have been revoked, rotated, or deleted on OpenRouter's side.

Generate a new key at https://openrouter.ai/keys, then replace it in your Memory Crystal settings: ${DASHBOARD_URL}/settings

{{scopeSummary}}

Requests for the affected operation will keep failing until a working key is added. This does not by itself establish that every memory update or scheduled job has stopped.`,
    variables: ["name", "keyLast4", "scopeSummary", "operation", "model"],
  },

  "openrouter-permission-denied": {
    subject: "Action needed: your OpenRouter key lacks permission",
    htmlBody: wrap(
      "OpenRouter Permission Denied",
      `${heading("OpenRouter refused the key ending in {{keyLast4}}, {{name}}.")}
      ${para("The key works, but OpenRouter denied permission for this request. This usually means the key's permissions or limits were changed on your OpenRouter account, or the model is restricted for your plan.")}
      ${para(`Check the key's permissions at <a href="https://openrouter.ai/keys" style="color:#4CC1E9;text-decoration:none;">openrouter.ai/keys</a>, then replace it in your Memory Crystal settings:`) }
      ${cta(`${DASHBOARD_URL}/settings`, "MANAGE OPENROUTER KEY")}
      ${muted("{{scopeSummary}}")}
      ${muted("Requests for the affected operation will keep failing until access is restored. This does not by itself establish that every memory update or scheduled job has stopped.")}`
    ),
    textBody: `OpenRouter refused the key ending in {{keyLast4}}, {{name}}.

The key works, but OpenRouter denied permission for this request. This usually means the key's permissions or limits were changed on your OpenRouter account, or the model is restricted for your plan.

Check the key's permissions at https://openrouter.ai/keys, then replace it in your Memory Crystal settings: ${DASHBOARD_URL}/settings

{{scopeSummary}}

Requests for the affected operation will keep failing until access is restored. This does not by itself establish that every memory update or scheduled job has stopped.`,
    variables: ["name", "keyLast4", "scopeSummary", "operation", "model"],
  },

  "openrouter-token-limit": {
    subject: "Action needed: your OpenRouter key hit its limit",
    htmlBody: wrap(
      "OpenRouter Token Limit Reached",
      `${heading("Your OpenRouter key hit its limit, {{name}}.")}
      ${para("The key ending in <strong>{{keyLast4}}</strong> is over its token or spending limit, so OpenRouter rejected a request. This can be a hard cap you set on your OpenRouter account or a prepaid balance that ran out.")}
      ${para("Raise the limit or top up at:")}
      ${cta(OPENROUTER_CREDITS_URL, "FIX OPENROUTER LIMIT")}
      ${muted(`Consider turning on <strong>Enable auto top up</strong> so credit refills automatically. {{scopeSummary}}`)}
      ${muted("Requests for the affected operation will keep failing until the limit is raised. This does not by itself establish that every memory update or scheduled job has stopped.")}`
    ),
    textBody: `Your OpenRouter key hit its limit, {{name}}.

The key ending in {{keyLast4}} is over its token or spending limit, so OpenRouter rejected a request. This can be a hard cap you set on your OpenRouter account or a prepaid balance that ran out.

Raise the limit or top up at: ${OPENROUTER_CREDITS_URL}

Consider turning on "Enable auto top up" so credit refills automatically. {{scopeSummary}}

Requests for the affected operation will keep failing until the limit is raised. This does not by itself establish that every memory update or scheduled job has stopped.`,
    variables: ["name", "keyLast4", "scopeSummary", "operation", "model"],
  },

  "openrouter-missing-key": {
    subject: "Add your OpenRouter key to keep memories flowing",
    htmlBody: wrap(
      "OpenRouter Key Missing",
      `${heading("Memory Crystal needs your OpenRouter key, {{name}}.")}
      ${para("Your account has no OpenRouter key configured, so a request that needed one could not be made. Memory Crystal never uses a shared platform key for your data — your own key keeps your memory private and billable to you.")}
      ${para("Add your key in Memory Crystal settings:")}
      ${cta(`${DASHBOARD_URL}/settings`, "ADD OPENROUTER KEY")}
      ${muted("{{scopeSummary}}")}
      ${muted("Requests for the affected operation will keep being skipped until a key is added. This does not by itself establish that every memory update or scheduled job has stopped.")}`
    ),
    textBody: `Memory Crystal needs your OpenRouter key, {{name}}.

Your account has no OpenRouter key configured, so a request that needed one could not be made. Memory Crystal never uses a shared platform key for your data — your own key keeps your memory private and billable to you.

Add your key in Memory Crystal settings: ${DASHBOARD_URL}/settings

{{scopeSummary}}

Requests for the affected operation will keep being skipped until a key is added. This does not by itself establish that every memory update or scheduled job has stopped.`,
    variables: ["name", "scopeSummary", "operation", "model"],
  },

  "openrouter-recovered": {
    subject: "OpenRouter requests for an affected operation are succeeding again",
    htmlBody: wrap(
      "OpenRouter Requests Recovered",
      `${heading("Good news, {{name}} — requests for the affected operation have succeeded again.")}
      ${para("Requests using your OpenRouter key for the operation we previously alerted you about have succeeded again over several hours. This does not confirm that all operations or scheduled jobs are running; it reflects the requests we observed. No further action is needed for this alert.")}
      ${muted("{{scopeSummary}}")}
      ${muted(`If you haven't already, consider turning on <strong>Enable auto top up</strong> at <a href="${OPENROUTER_CREDITS_URL}" style="color:#2180D6;text-decoration:none;">openrouter.ai/credits</a> so an empty balance never interrupts your memory again.`)}`
    ),
    textBody: `Good news, {{name}} — requests for the affected operation have succeeded again.

Requests using your OpenRouter key for the operation we previously alerted you about have succeeded again over several hours. This does not confirm that all operations or scheduled jobs are running; it reflects the requests we observed. No further action is needed for this alert.

{{scopeSummary}}

If you haven't already, consider turning on "Enable auto top up" at ${OPENROUTER_CREDITS_URL} so an empty balance never interrupts your memory again.`,
    variables: ["name", "scopeSummary", "operation", "model"],
  },

  "memory-stopped-updating": {
    subject: "Heads up: some OpenRouter requests have repeatedly failed",
    htmlBody: wrap(
      "Repeated OpenRouter Failures",
      `${heading("Some OpenRouter requests have repeatedly failed, {{name}}.")}
      ${para("Some OpenRouter requests have repeatedly failed over at least 24 hours (temporary provider limits or outages). This does not establish that all memory updates or nightly processing stopped; it reflects the requests we observed.")}
      ${muted("{{scopeSummary}}")}
      ${para("No action is required from you — Memory Crystal keeps retrying on its normal schedule, and we will email you when requests for this operation succeed again.")}
      ${muted(`If this continues for more than a few days, check your key at <a href="${OPENROUTER_CREDITS_URL}" style="color:#2180D6;text-decoration:none;">openrouter.ai/credits</a> and your OpenRouter provider status page.`)}`
    ),
    textBody: `Some OpenRouter requests have repeatedly failed, {{name}}.

Some OpenRouter requests have repeatedly failed over at least 24 hours (temporary provider limits or outages). This does not establish that all memory updates or nightly processing stopped; it reflects the requests we observed.

{{scopeSummary}}

No action is required from you — Memory Crystal keeps retrying on its normal schedule, and we will email you when requests for this operation succeed again.

If this continues for more than a few days, check your key at ${OPENROUTER_CREDITS_URL} and your OpenRouter provider status page.`,
    variables: ["name", "scopeSummary", "operation", "model"],
  },

  "openrouter-alert-overflow": {
    subject: "Heads up: many distinct OpenRouter request types are failing",
    htmlBody: wrap(
      "Many OpenRouter Request Types Failing",
      `${heading("Many distinct OpenRouter request types are failing, {{name}}.")}
      ${para("More distinct OpenRouter request types (operation, model and key combinations) have failed for your account than Memory Crystal tracks individually, so per-request alerts are paused for the extra ones. This does not establish that all memory updates or nightly processing stopped.")}
      ${para(`Check your key and credit at <a href="${OPENROUTER_CREDITS_URL}" style="color:#2180D6;text-decoration:none;">openrouter.ai/credits</a> and your Memory Crystal settings:`)}
      ${cta(`${DASHBOARD_URL}/settings`, "REVIEW OPENROUTER SETTINGS")}`
    ),
    textBody: `Many distinct OpenRouter request types are failing, {{name}}.

More distinct OpenRouter request types (operation, model and key combinations) have failed for your account than Memory Crystal tracks individually, so per-request alerts are paused for the extra ones. This does not establish that all memory updates or nightly processing stopped.

Check your key and credit at ${OPENROUTER_CREDITS_URL} and your Memory Crystal settings: ${DASHBOARD_URL}/settings`,
    variables: ["name"],
  },
};

// ── Previous shipped provider defaults (ILL-184 wording) ───────────────────
// Used only to recognise saved templates that are byte-identical to the
// defaults shipped before ILL-302 so the revised truthful wording can be used
// transparently. No stored row is rewritten; custom content is always kept.
export const PREVIOUS_DEFAULT_TEMPLATES: Record<string, EmailTemplateDefault> = {
  "openrouter-out-of-credit": {
    subject: "Action needed: your OpenRouter account is out of credit",
    htmlBody: wrap(
      "OpenRouter Out of Credit",
      `${heading("Your OpenRouter account is out of credit, {{name}}.")}
      ${para("Memory Crystal uses your own OpenRouter key for memory capture, recall, and the nightly Reflection Cycle. OpenRouter is rejecting that key because its credit balance is empty.")}
      ${para("Top up your account, or turn on <strong>Enable auto top up</strong> so credit refills automatically:")}
      ${cta(OPENROUTER_CREDITS_URL, "FIX OPENROUTER CREDIT")}
      ${muted(`Key ending in {{keyLast4}} is affected.`)}
      ${muted("While credit is empty, new memories are not captured and recall and reflection are paused. Everything resumes automatically the moment credit is restored.")}`
    ),
    textBody: `Your OpenRouter account is out of credit, {{name}}.

Memory Crystal uses your own OpenRouter key for memory capture, recall, and the nightly Reflection Cycle. OpenRouter is rejecting that key because its credit balance is empty.

Top up your account, or turn on "Enable auto top up" so credit refills automatically:
${OPENROUTER_CREDITS_URL}

Key ending in {{keyLast4}} is affected.

While credit is empty, new memories are not captured and recall and reflection are paused. Everything resumes automatically the moment credit is restored.`,
    variables: ["name", "keyLast4"],
  },

  "openrouter-key-revoked": {
    subject: "Action needed: your OpenRouter key is no longer accepted",
    htmlBody: wrap(
      "OpenRouter Key Revoked",
      `${heading("Your OpenRouter key was rejected, {{name}}.")}
      ${para("Memory Crystal could not authenticate with the OpenRouter key ending in <strong>{{keyLast4}}</strong>. The key may have been revoked, rotated, or deleted on OpenRouter's side.")}
      ${para(`Generate a new key at <a href="https://openrouter.ai/keys" style="color:#4CC1E9;text-decoration:none;">openrouter.ai/keys</a>, then replace it in your Memory Crystal settings:`) }
      ${cta(`${DASHBOARD_URL}/settings`, "UPDATE OPENROUTER KEY")}
      ${muted("Until a working key is added, new memories are not captured and recall and reflection are paused.")}`
    ),
    textBody: `Your OpenRouter key was rejected, {{name}}.

Memory Crystal could not authenticate with the OpenRouter key ending in {{keyLast4}}. The key may have been revoked, rotated, or deleted on OpenRouter's side.

Generate a new key at https://openrouter.ai/keys, then replace it in your Memory Crystal settings: ${DASHBOARD_URL}/settings

Until a working key is added, new memories are not captured and recall and reflection are paused.`,
    variables: ["name", "keyLast4"],
  },

  "openrouter-permission-denied": {
    subject: "Action needed: your OpenRouter key lacks permission",
    htmlBody: wrap(
      "OpenRouter Permission Denied",
      `${heading("OpenRouter refused the key ending in {{keyLast4}}, {{name}}.")}
      ${para("The key works, but OpenRouter denied permission for this request. This usually means the key's permissions or limits were changed on your OpenRouter account, or the model is restricted for your plan.")}
      ${para(`Check the key's permissions at <a href="https://openrouter.ai/keys" style="color:#4CC1E9;text-decoration:none;">openrouter.ai/keys</a>, then replace it in your Memory Crystal settings:`) }
      ${cta(`${DASHBOARD_URL}/settings`, "MANAGE OPENROUTER KEY")}
      ${muted("Until access is restored, new memories are not captured and recall and reflection are paused.")}`
    ),
    textBody: `OpenRouter refused the key ending in {{keyLast4}}, {{name}}.

The key works, but OpenRouter denied permission for this request. This usually means the key's permissions or limits were changed on your OpenRouter account, or the model is restricted for your plan.

Check the key's permissions at https://openrouter.ai/keys, then replace it in your Memory Crystal settings: ${DASHBOARD_URL}/settings

Until access is restored, new memories are not captured and recall and reflection are paused.`,
    variables: ["name", "keyLast4"],
  },

  "openrouter-token-limit": {
    subject: "Action needed: your OpenRouter key hit its limit",
    htmlBody: wrap(
      "OpenRouter Token Limit Reached",
      `${heading("Your OpenRouter key hit its limit, {{name}}.")}
      ${para("The key ending in <strong>{{keyLast4}}</strong> is over its token or spending limit, so OpenRouter stopped accepting requests. This can be a hard cap you set on your OpenRouter account or a prepaid balance that ran out.")}
      ${para("Raise the limit or top up at:")}
      ${cta(OPENROUTER_CREDITS_URL, "FIX OPENROUTER LIMIT")}
      ${muted(`Consider turning on <strong>Enable auto top up</strong> so credit refills automatically.`)}
      ${muted("Until the limit is raised, new memories are not captured and recall and reflection are paused. Everything resumes automatically once requests are accepted again.")}`
    ),
    textBody: `Your OpenRouter key hit its limit, {{name}}.

The key ending in {{keyLast4}} is over its token or spending limit, so OpenRouter stopped accepting requests. This can be a hard cap you set on your OpenRouter account or a prepaid balance that ran out.

Raise the limit or top up at: ${OPENROUTER_CREDITS_URL}

Consider turning on "Enable auto top up" so credit refills automatically.

Until the limit is raised, new memories are not captured and recall and reflection are paused. Everything resumes automatically once requests are accepted again.`,
    variables: ["name", "keyLast4"],
  },

  "openrouter-missing-key": {
    subject: "Add your OpenRouter key to keep memories flowing",
    htmlBody: wrap(
      "OpenRouter Key Missing",
      `${heading("Memory Crystal needs your OpenRouter key, {{name}}.")}
      ${para("Your account has no OpenRouter key configured, so memory capture, recall, and the nightly Reflection Cycle are paused. Memory Crystal never uses a shared platform key for your data — your own key keeps your memory private and billable to you.")}
      ${para("Add your key in Memory Crystal settings:")}
      ${cta(`${DASHBOARD_URL}/settings`, "ADD OPENROUTER KEY")}
      ${muted("Once a key is added, memory capture and reflection resume automatically on the next cycle.")}`
    ),
    textBody: `Memory Crystal needs your OpenRouter key, {{name}}.

Your account has no OpenRouter key configured, so memory capture, recall, and the nightly Reflection Cycle are paused. Memory Crystal never uses a shared platform key for your data — your own key keeps your memory private and billable to you.

Add your key in Memory Crystal settings: ${DASHBOARD_URL}/settings

Once a key is added, memory capture and reflection resume automatically on the next cycle.`,
    variables: ["name"],
  },

  "openrouter-recovered": {
    subject: "Your OpenRouter connection is working again",
    htmlBody: wrap(
      "OpenRouter Recovered",
      `${heading("Good news, {{name}} — OpenRouter is working again.")}
      ${para("A request using your OpenRouter key just succeeded, so memory capture, recall, and the nightly Reflection Cycle have resumed automatically. No further action is needed.")}
      ${muted(`If you haven't already, consider turning on <strong>Enable auto top up</strong> at <a href="${OPENROUTER_CREDITS_URL}" style="color:#2180D6;text-decoration:none;">openrouter.ai/credits</a> so an empty balance never interrupts your memory again.`)}`
    ),
    textBody: `Good news, {{name}} — OpenRouter is working again.

A request using your OpenRouter key just succeeded, so memory capture, recall, and the nightly Reflection Cycle have resumed automatically. No further action is needed.

If you haven't already, consider turning on "Enable auto top up" at ${OPENROUTER_CREDITS_URL} so an empty balance never interrupts your memory again.`,
    variables: ["name"],
  },

  "memory-stopped-updating": {
    subject: "Heads up: your memory has stopped updating",
    htmlBody: wrap(
      "Memory Stopped Updating",
      `${heading("Your memory has stopped updating, {{name}}.")}
      ${para("For two days in a row, OpenRouter has been unavailable for your account (temporary provider limits or outages), so the nightly Reflection Cycle could not distil new memories.")}
      ${para("No action is required from you — Memory Crystal will resume automatically as soon as OpenRouter is reachable again, and we will email you when it does.")}
      ${muted(`If this continues for more than a few days, check your key at <a href="${OPENROUTER_CREDITS_URL}" style="color:#2180D6;text-decoration:none;">openrouter.ai/credits</a> and your OpenRouter provider status page.`)}`
    ),
    textBody: `Your memory has stopped updating, {{name}}.

For two days in a row, OpenRouter has been unavailable for your account (temporary provider limits or outages), so the nightly Reflection Cycle could not distil new memories.

No action is required from you — Memory Crystal will resume automatically as soon as OpenRouter is reachable again, and we will email you when it does.

If this continues for more than a few days, check your key at ${OPENROUTER_CREDITS_URL} and your OpenRouter provider status page.`,
    variables: ["name"],
  },
};

export type SavedEmailTemplate = { subject: string; htmlBody: string; textBody: string; enabled: boolean };

/**
 * Pick the content to render for `slug`. A saved template is used verbatim
 * unless its subject + HTML + text exactly match a previous shipped default,
 * in which case the current default content replaces it (the enabled flag is
 * always taken from the saved row). Legacy non-engagement unsubscribe links become account
 * settings links. Absent saved row → current default.
 */
export function resolveEffectiveTemplate(
  slug: string,
  saved: SavedEmailTemplate | null | undefined,
): { subject: string; htmlBody: string; textBody: string; enabled: boolean; origin: "default" | "saved" | "saved-default-upgraded" } | null {
  const current = DEFAULT_TEMPLATES[slug];
  if (!saved) {
    return current ? { ...current, enabled: true, origin: "default" } : null;
  }
  const previous = PREVIOUS_DEFAULT_TEMPLATES[slug];
  const matchesPrevious =
    previous !== undefined &&
    current !== undefined &&
    saved.subject === previous.subject &&
    saved.htmlBody === previous.htmlBody &&
    saved.textBody === previous.textBody;
  if (matchesPrevious) {
    return { subject: current.subject, htmlBody: current.htmlBody, textBody: current.textBody, enabled: saved.enabled, origin: "saved-default-upgraded" };
  }
  const htmlBody = !ENGAGEMENT_TEMPLATE_SLUGS.has(slug)
    ? saved.htmlBody.replace(legacyUnsubscribeLink, accountFooter)
    : saved.htmlBody;
  return { subject: saved.subject, htmlBody, textBody: saved.textBody, enabled: saved.enabled, origin: "saved" };
}
