import { makeFunctionReference } from "convex/server";

const escapeHtml = (s: string) =>
  String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const logDryRunEmailRef = makeFunctionReference<"mutation">("crystal/seed:logDryRunEmail");

type EmailActionCtx = {
  runMutation?: (mutation: unknown, args: Record<string, unknown>) => Promise<unknown>;
};

type EmailPayload = {
  to: string;
  subject: string;
  text: string;
  html: string;
};

const logDryRunEmail = async (ctx: EmailActionCtx | undefined, payload: EmailPayload) => {
  if (ctx?.runMutation) {
    await ctx.runMutation(logDryRunEmailRef, {
      to: payload.to,
      subject: payload.subject,
      body: payload.text,
      createdAt: Date.now(),
    });
    return;
  }
  console.log(`[email:dry-run] ${payload.subject}`);
};

const sendEmail = async (ctx: EmailActionCtx | undefined, payload: EmailPayload) => {
  if (process.env.CRYSTAL_EMAIL_DRY_RUN === "1") {
    await logDryRunEmail(ctx, payload);
    return;
  }

  const apiKey = process.env.SENDGRID_API_KEY;
  if (!apiKey) throw new Error("Missing SENDGRID_API_KEY");

  const response = await fetch("https://api.sendgrid.com/v3/mail/send", {
    method: "POST",
    headers: {
      Authorization: `Bearer ${apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      personalizations: [{ to: [{ email: payload.to }] }],
      from: { email: "noreply@memorycrystal.ai", name: "Memory Crystal" },
      subject: payload.subject,
      content: [
        { type: "text/plain", value: payload.text },
        { type: "text/html", value: payload.html },
      ],
    }),
  });

  if (!response.ok) {
    const err = await response.text();
    throw new Error(`SendGrid error: ${response.status} ${err}`);
  }
};

export async function sendVerificationEmail({
  to,
  code,
  ctx,
}: {
  to: string;
  code: string;
  ctx?: EmailActionCtx;
}) {
  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Verify your Memory Crystal account</title>
</head>
<body style="margin:0;padding:0;background:#0d1820;font-family:'Courier New',monospace;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d1820;min-height:100vh;">
    <tr><td align="center" style="padding:40px 20px;">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#0f1e29;border:1px solid rgba(255,255,255,0.1);max-width:480px;width:100%;">
        <tr><td style="padding:40px 40px 24px;">
          <table cellpadding="0" cellspacing="0">
            <tr>
              <td style="color:#4CC1E9;font-size:24px;letter-spacing:2px;font-family:'Courier New',monospace;font-weight:bold;">
                ◈ MEMORY CRYSTAL
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 40px 32px;">
          <p style="color:rgba(255,255,255,0.9);font-size:15px;line-height:1.6;margin:0 0 24px;">
            Your verification code:
          </p>
          <div style="background:#0d1820;border:1px solid #2180D6;padding:24px;text-align:center;margin-bottom:24px;">
            <span style="font-family:'Courier New',monospace;font-size:36px;font-weight:bold;letter-spacing:12px;color:#4CC1E9;">
              ${escapeHtml(code)}
            </span>
          </div>
          <p style="color:rgba(255,255,255,0.5);font-size:13px;line-height:1.6;margin:0 0 8px;">
            This code expires in 15 minutes. If you didn't request this, you can safely ignore this email.
          </p>
        </td></tr>
        <tr><td style="padding:24px 40px;border-top:1px solid rgba(255,255,255,0.07);">
          <p style="color:rgba(255,255,255,0.3);font-size:12px;margin:0;">
            Memory Crystal · Persistent memory for your AI agents · <a href="https://memorycrystal.ai" style="color:#2180D6;text-decoration:none;">memorycrystal.ai</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await sendEmail(ctx, {
    to,
    subject: `${code} — your Memory Crystal verification code`,
    text: `Your Memory Crystal verification code is: ${code}\n\nThis code expires in 15 minutes.`,
    html,
  });
}

export async function sendPasswordResetEmail({
  to,
  code,
  ctx,
}: {
  to: string;
  code: string;
  ctx?: EmailActionCtx;
}) {
  const html = `<!DOCTYPE html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Reset your Memory Crystal password</title>
</head>
<body style="margin:0;padding:0;background:#0d1820;font-family:'Courier New',monospace;">
  <table width="100%" cellpadding="0" cellspacing="0" style="background:#0d1820;min-height:100vh;">
    <tr><td align="center" style="padding:40px 20px;">
      <table width="480" cellpadding="0" cellspacing="0" style="background:#0f1e29;border:1px solid rgba(255,255,255,0.1);max-width:480px;width:100%;">
        <tr><td style="padding:40px 40px 24px;">
          <table cellpadding="0" cellspacing="0">
            <tr>
              <td style="color:#4CC1E9;font-size:24px;letter-spacing:2px;font-family:'Courier New',monospace;font-weight:bold;">
                ◈ MEMORY CRYSTAL
              </td>
            </tr>
          </table>
        </td></tr>
        <tr><td style="padding:0 40px 32px;">
          <p style="color:rgba(255,255,255,0.9);font-size:15px;line-height:1.6;margin:0 0 24px;">
            Your password reset code:
          </p>
          <div style="background:#0d1820;border:1px solid #2180D6;padding:24px;text-align:center;margin-bottom:24px;">
            <span style="font-family:'Courier New',monospace;font-size:36px;font-weight:bold;letter-spacing:12px;color:#4CC1E9;">
              ${escapeHtml(code)}
            </span>
          </div>
          <p style="color:rgba(255,255,255,0.5);font-size:13px;line-height:1.6;margin:0 0 8px;">
            This code expires in 15 minutes. If you didn't request this, you can safely ignore this email.
          </p>
        </td></tr>
        <tr><td style="padding:24px 40px;border-top:1px solid rgba(255,255,255,0.07);">
          <p style="color:rgba(255,255,255,0.3);font-size:12px;margin:0;">
            Memory Crystal · Persistent memory for your AI agents · <a href="https://memorycrystal.ai" style="color:#2180D6;text-decoration:none;">memorycrystal.ai</a>
          </p>
        </td></tr>
      </table>
    </td></tr>
  </table>
</body>
</html>`;

  await sendEmail(ctx, {
    to,
    subject: `${code} — reset your Memory Crystal password`,
    text: `Your Memory Crystal password reset code is: ${code}\n\nThis code expires in 15 minutes.`,
    html,
  });
}
