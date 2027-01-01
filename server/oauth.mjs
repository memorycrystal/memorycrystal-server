import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const SCOPE = "memory";
const ACCESS_PREFIX = "mcat_";
const MCP_PATHS = new Set(["/mcp", "/mcp/", "/api/mcp", "/api/mcp/"]);
const TOOL_MODES = ["hybrid", "classic"];
const RELAYED = new Map([["/oauth/authorize", ["GET", "authorize"]], ["/oauth/token", ["POST", "token"]], ["/oauth/register", ["POST", "register"]]]);
const PASSED_BACK = ["content-type", "location", "retry-after", "referrer-policy", "x-frame-options", "content-security-policy"];
const MAX_FORM_BYTES = 16 * 1024;
const BACKEND_TIMEOUT_MS = 10_000;
const PROOF_TTL_MS = 10 * 60 * 1000;
const CSRF_COOKIE = "mc_oauth_csrf";

export const OFF_MESSAGE = "Sign-in is off because this server does not know its public address. Set MEMORY_CRYSTAL_PUBLIC_URL to the address people use, such as https://memory.example.com, and restart. Apps that send the key still work.";

const sha256 = (value) => createHash("sha256").update(value).digest();
const sameSecret = (given, expected) => typeof given === "string" && timingSafeEqual(sha256(given), sha256(expected));
const escape = (text) => String(text).replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

export function resourceFor(publicUrl, path, search) {
  if (!MCP_PATHS.has(path)) return null;
  const query = new URLSearchParams(search);
  const modes = query.getAll("tool_mode");
  if (modes.length > 1 || [...query.keys()].some((key) => key !== "tool_mode")) return null;
  const mode = modes[0]?.trim().toLowerCase();
  if (mode !== undefined && !TOOL_MODES.includes(mode)) return null;
  return `${publicUrl}${path}${mode ? `?tool_mode=${mode}` : ""}`;
}

export function challenge(publicUrl, path, search, error) {
  const resource = new URL(resourceFor(publicUrl, path, search) ?? `${publicUrl}/mcp`);
  const metadata = `${publicUrl}/.well-known/oauth-protected-resource${resource.pathname}${resource.search}`;
  return `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${SCOPE}"`;
}

export function authorizationServerMetadata(publicUrl) {
  return {
    issuer: publicUrl,
    authorization_endpoint: `${publicUrl}/oauth/authorize`,
    token_endpoint: `${publicUrl}/oauth/token`,
    registration_endpoint: `${publicUrl}/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export const isAccessToken = (header) => /^Bearer +mcat_\S+$/i.test(header ?? "");

const STYLE = `*{box-sizing:border-box;border-radius:0}
:root{--void:#F3F7FA;--surface:#FFFFFF;--panel:#EAF1F7;--control:#DCE7F0;--text:#0D1820;--muted:#46637A;--border:rgba(13,24,32,.14);--accent:#1B6FBB;--accent-hover:#2180D6;--warn:#8A4B00;--warn-bg:#FFF4E0}
@media (prefers-color-scheme:dark){:root{--void:#0D1820;--surface:#111C28;--panel:#162636;--control:#1A3042;--text:#E8F0F8;--muted:#7A9AB5;--border:rgba(124,178,219,.2);--accent:#2180D6;--accent-hover:#4CC1E9;--warn:#FFD28A;--warn-bg:#2A2110}}
body{margin:0;background:var(--void);color:var(--text);font:16px/1.6 system-ui,sans-serif}
main{max-width:560px;margin:0 auto;padding:48px 16px}
h1{font-size:24px;line-height:1.3;margin:0 0 12px}
p{margin:0 0 12px;color:var(--muted)}strong,b{color:var(--text)}
section{background:var(--surface);border:1px solid var(--border);padding:20px;margin-top:16px}
dl{margin:0}dt{font-size:13px;color:var(--muted);margin-top:12px}dt:first-child{margin-top:0}dd{margin:2px 0 0;overflow-wrap:anywhere}
.name{font-weight:600}.note{font-size:13px;color:var(--muted)}
.warn{background:var(--warn-bg);color:var(--warn);border:1px solid var(--border);padding:12px;margin-top:16px}
label{display:block;font-size:14px;margin-bottom:6px}
input[type=password]{width:100%;font:inherit;color:var(--text);background:var(--control);border:1px solid var(--border);padding:10px 12px}
.actions{display:flex;gap:12px;margin-top:20px;flex-wrap:wrap}
button{font:inherit;font-weight:600;padding:10px 20px;border:1px solid var(--border);cursor:pointer;background:var(--control);color:var(--text);min-height:44px}
button.primary{background:var(--accent);border-color:var(--accent);color:#fff}button.primary:hover{background:var(--accent-hover)}
ul{list-style:none;margin:0;padding:0}li{border-top:1px solid var(--border);padding:12px 0;display:flex;justify-content:space-between;gap:12px;align-items:center;flex-wrap:wrap}li:first-child{border-top:0}
code{font:14px ui-monospace,monospace}`;

function page(title, body) {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="light dark">
<meta name="referrer" content="same-origin"><title>${escape(title)}</title><style>${STYLE}</style></head>
<body><main>${body}</main></body></html>
`;
}

function readBody(req) {
  return new Promise((resolve) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => { size += chunk.length; if (size <= MAX_FORM_BYTES) chunks.push(chunk); });
    req.on("end", () => resolve(size > MAX_FORM_BYTES ? null : Buffer.concat(chunks)));
    req.on("error", () => resolve(null));
  });
}

async function readForm(req) {
  const body = await readBody(req);
  if (!body || !/^application\/x-www-form-urlencoded\b/i.test(req.headers["content-type"] ?? "")) return null;
  const form = new Map();
  for (const [name, value] of new URLSearchParams(body.toString("utf8"))) {
    if (form.has(name)) return null;
    form.set(name, value);
  }
  return form;
}

function readCookie(header, name) {
  for (const part of String(header ?? "").split(";")) {
    const [key, ...rest] = part.trim().split("=");
    if (key === name) return rest.join("=");
  }
  return undefined;
}

export function createOAuth({ apiKey, publicUrl, state, sitePort, now = Date.now }) {
  const backend = `http://127.0.0.1:${sitePort}`;
  const secure = publicUrl?.startsWith("https://") ?? false;
  const proofKey = createHmac("sha256", apiKey).update("oauth-apps-proof").digest();

  const htmlHeaders = (formAction = "'self'") => ({
    "content-type": "text/html; charset=utf-8", "referrer-policy": "same-origin", "x-frame-options": "DENY",
    "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action ${formAction}; frame-ancestors 'none'`,
    "cross-origin-opener-policy": "same-origin",
  });

  async function backendCall(path, { method = "POST", body, token = state.token } = {}) {
    const response = await fetch(`${backend}/api/oauth/${path}`, {
      method,
      headers: { authorization: `Bearer ${token}`, ...(body && { "content-type": "application/json" }) },
      body: body && JSON.stringify(body),
      signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
    });
    return { status: response.status, body: await response.json().catch(() => null) };
  }


  const proof = (expires) => `${expires}.${createHmac("sha256", proofKey).update(String(expires)).digest("base64url")}`;
  function proofValid(value) {
    const [expires] = String(value ?? "").split(".", 1);
    return /^\d+$/.test(expires) && Number(expires) > now() && sameSecret(value, proof(Number(expires)));
  }

  function fromOwnPage(req, form) {
    const origin = req.headers.origin;
    const site = req.headers["sec-fetch-site"];
    const cookie = readCookie(req.headers.cookie, CSRF_COOKIE);
    return origin === publicUrl && (site === undefined || site === "same-origin") &&
      typeof cookie === "string" && cookie.length >= 32 && sameSecret(form.get("csrf"), cookie);
  }

  function newCsrf() {
    const value = randomBytes(32).toString("base64url");
    const cookie = `${CSRF_COOKIE}=${value}; Path=/oauth; HttpOnly; SameSite=Strict${secure ? "; Secure" : ""}`;
    return { value, cookie };
  }

  const keyForm = ({ action, title, intro, csrf, request, error }) => page(title, `
<h1>${escape(title)}</h1>
<p>${intro}</p>
<section><form method="post" action="${action}">
${request ? `<input type="hidden" name="request" value="${escape(request)}">` : ""}<input type="hidden" name="csrf" value="${escape(csrf)}"><input type="hidden" name="step" value="key">
<label for="key">Server key (<code>MEMORY_CRYSTAL_API_KEY</code>)</label>
<input id="key" name="key" type="password" autocomplete="off" required autofocus>
${error ? `<p class="warn" role="alert">${escape(error)}</p>` : ""}
<div class="actions"><button class="primary" type="submit">Continue</button></div>
</form></section>
<p class="note">The key is in this service's variables in your hosting dashboard. It is checked here on your own server and never sent to the app.</p>`);

  const message = (title, text) => page(title, `<h1>${escape(title)}</h1><p>${escape(text)}</p>`);

  function consentPage({ view, csrf, request }) {
    const scheme = view.redirectIsLoopback ? "http" : "https";
    const name = view.clientName ? `<span class="name">${escape(view.clientName)}</span>` : "<span class=\"name\">An app that gave no name</span>";
    const html = page("Connect an app", `
<h1>An app wants to use your memory</h1>
<section><dl>
<dt>The app calls itself</dt><dd>${name}<div class="note">Memory Crystal has not checked this name.</div></dd>
${view.clientHost ? `<dt>Published by</dt><dd><b>${escape(view.clientHost)}</b><div class="note">Its description was read from this address.</div></dd>` : ""}
<dt>After you decide, you go back to</dt><dd><b>${escape(view.redirectHost)}</b></dd>
<dt>It will be able to</dt><dd>${escape(view.scope)}</dd>
</dl>
${view.redirectIsLoopback ? '<p class="warn">This address is on your own computer. Approve only if you started this connection yourself, just now.</p>' : ""}
<form method="post" action="/oauth/consent">
<input type="hidden" name="request" value="${escape(request)}"><input type="hidden" name="csrf" value="${escape(csrf)}">
<input type="hidden" name="consent" value="${escape(view.consentToken)}"><input type="hidden" name="step" value="decide">
<div class="actions"><button class="primary" type="submit" name="decision" value="approve">Approve</button><button type="submit" name="decision" value="deny">Deny</button></div>
</form></section>
<p class="note">Approve only apps you trust with every memory on this server. You can disconnect an app at any time at <code>${escape(publicUrl)}/oauth/apps</code>.</p>`);
    return { html, formAction: `'self' ${scheme}://${view.redirectHost}` };
  }

  function appsPage({ apps, csrf, notice }) {
    const token = proof(now() + PROOF_TTL_MS);
    const rows = apps.map((app) => `<li><div><span class="name">${escape(app.name ?? "An app that gave no name")}</span>
<div class="note">${app.clientHost ? `Published by ${escape(app.clientHost)}. ` : ""}Goes back to ${escape(app.redirectHost)}. Connected ${escape(new Date(app.createdAt).toISOString().slice(0, 10))}.</div></div>
<form method="post" action="/oauth/apps"><input type="hidden" name="csrf" value="${escape(csrf)}"><input type="hidden" name="proof" value="${escape(token)}">
<input type="hidden" name="step" value="disconnect"><input type="hidden" name="id" value="${escape(app.id)}"><button type="submit">Disconnect</button></form></li>`).join("\n");
    return page("Connected apps", `<h1>Connected apps</h1>
${notice ? `<p role="status">${escape(notice)}</p>` : ""}
<section>${apps.length ? `<ul>${rows}</ul>` : "<p>No app is connected.</p>"}</section>
<p class="note">Disconnecting takes effect at once: the app has to sign in again.</p>`);
  }

  async function relay(req, res, path, send) {
    const [method, target] = RELAYED.get(path);
    if (req.method !== method) return send(405, { error: "Method not allowed" }, { allow: method });
    const body = method === "POST" ? await readBody(req) : undefined;
    if (body === null) return send(413, { error: "invalid_request", error_description: "The request is too large." });
    let answer;
    try {
      answer = await fetch(`${backend}/api/oauth/${target}${req.url.slice(path.length)}`, {
        method, body, redirect: "manual", signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
        headers: body ? { "content-type": req.headers["content-type"] ?? "application/octet-stream" } : {},
      });
    } catch {
      return send(503, { error: "temporarily_unavailable", error_description: "Sign-in is not available right now. Try again shortly." });
    }
    const headers = {};
    for (const name of PASSED_BACK) { const value = answer.headers.get(name); if (value) headers[name] = value; }
    return send(answer.status, Buffer.from(await answer.arrayBuffer()).toString("utf8"), headers);
  }

  async function consent(req, res, send) {
    const query = new URL(req.url, "http://localhost").searchParams;
    if (req.method === "GET") {
      const csrf = newCsrf();
      const request = query.get("request") ?? "";
      if (!request) return send(400, message("Sign-in link not valid", "This link has no sign-in request. Start again from the app."), htmlHeaders("'none'"));
      return send(200, keyForm({ action: "/oauth/consent", title: "Sign in to your memory server", csrf: csrf.value, request,
        intro: "An app asked to connect to this Memory Crystal server. Enter the server's key to see what it asks for." }), { ...htmlHeaders(), "set-cookie": csrf.cookie });
    }
    if (req.method !== "POST") return send(405, { error: "Method not allowed" }, { allow: "GET, POST" });
    const form = await readForm(req);
    if (!form || !fromOwnPage(req, form)) return send(403, message("Request refused", "This form did not come from this server's own page. Open the link from the app again."), htmlHeaders("'none'"));
    const request = form.get("request") ?? "";
    const csrf = form.get("csrf");
    if (!state.ready) return send(503, message("Still starting", "The server is still starting. Try again in a minute."), htmlHeaders("'none'"));
    if (form.get("step") === "key") {
      if (!sameSecret(form.get("key"), apiKey)) {
        const error = "That is not this server's key.";
        return send(401, keyForm({ action: "/oauth/consent", title: "Sign in to your memory server", csrf, request, error,
          intro: "An app asked to connect to this Memory Crystal server. Enter the server's key to see what it asks for." }), htmlHeaders());
      }
      const opened = await backendCall("consent", { body: { action: "open", request } }).catch(() => null);
      if (!opened?.body?.ok) return send(opened ? 400 : 503, message("Sign-in request not valid", opened?.body?.description ?? "The server could not open this request. Try again."), htmlHeaders("'none'"));
      const view = consentPage({ view: opened.body, csrf, request });
      return send(200, view.html, htmlHeaders(view.formAction));
    }
    if (form.get("step") === "decide") {
      const approve = form.get("decision") === "approve";
      if (!approve && form.get("decision") !== "deny") return send(400, message("Request refused", "Choose Approve or Deny."), htmlHeaders("'none'"));
      const decided = await backendCall("consent", { body: { action: approve ? "approve" : "deny", request, consentToken: form.get("consent") ?? "" } }).catch(() => null);
      if (!decided?.body?.ok) return send(decided ? 400 : 503, message("Sign-in request not valid", decided?.body?.description ?? "The server could not finish this request. Try again."), htmlHeaders("'none'"));
      return send(303, "", { location: decided.body.redirectTo, "referrer-policy": "no-referrer" });
    }
    return send(400, message("Request refused", "Unknown step."), htmlHeaders("'none'"));
  }

  async function apps(req, res, send) {
    const intro = "Enter the server's key to see the apps that signed in to this server, and disconnect any of them.";
    if (req.method === "GET") {
      const csrf = newCsrf();
      return send(200, keyForm({ action: "/oauth/apps", title: "Connected apps", csrf: csrf.value, intro }), { ...htmlHeaders(), "set-cookie": csrf.cookie });
    }
    if (req.method !== "POST") return send(405, { error: "Method not allowed" }, { allow: "GET, POST" });
    const form = await readForm(req);
    if (!form || !fromOwnPage(req, form)) return send(403, message("Request refused", "This form did not come from this server's own page. Open /oauth/apps again."), htmlHeaders("'none'"));
    const csrf = form.get("csrf");
    if (!state.ready) return send(503, message("Still starting", "The server is still starting. Try again in a minute."), htmlHeaders("'none'"));
    let notice;
    if (form.get("step") === "key") {
      if (!sameSecret(form.get("key"), apiKey)) {
        return send(401, keyForm({ action: "/oauth/apps", title: "Connected apps", csrf, intro, error: "That is not this server's key." }), htmlHeaders());
      }
    } else if (form.get("step") === "disconnect") {
      if (!proofValid(form.get("proof"))) return send(403, keyForm({ action: "/oauth/apps", title: "Connected apps", csrf, intro, error: "This page is too old. Enter the key again." }), htmlHeaders());
      const done = await backendCall("apps", { body: { id: form.get("id") ?? "" } }).catch(() => null);
      if (done?.status !== 200 && done?.status !== 404) return send(503, message("Not available", "The server could not disconnect the app. Try again."), htmlHeaders("'none'"));
      notice = done.status === 200 ? "Disconnected." : "That app was already disconnected.";
    } else {
      return send(400, message("Request refused", "Unknown step."), htmlHeaders("'none'"));
    }
    const listed = await backendCall("apps", { method: "GET" }).catch(() => null);
    if (!Array.isArray(listed?.body?.apps)) return send(503, message("Not available", "The server could not list the apps. Try again."), htmlHeaders("'none'"));
    return send(200, appsPage({ apps: listed.body.apps, csrf, notice }), htmlHeaders());
  }

  return {
    enabled: publicUrl !== null,

    handle(req, res, path, send) {
      const search = req.url.slice(path.length);
      const wellKnownResource = path === "/.well-known/oauth-protected-resource" || path.startsWith("/.well-known/oauth-protected-resource/");
      const isOAuth = wellKnownResource || path === "/.well-known/oauth-authorization-server" || path === "/oauth/consent" || path === "/oauth/apps" || RELAYED.has(path);
      if (!isOAuth) return false;
      if (!publicUrl) {
        send(404, { error: OFF_MESSAGE });
        return true;
      }
      const reply = (promise) => promise.catch((error) => {
        console.error(`[gateway] sign-in ${path} failed: ${error?.name ?? "error"}`);
        send(500, { error: "Sign-in failed on this server. The server log has the details." });
      });
      if (wellKnownResource) {
        const resource = resourceFor(publicUrl, path.slice("/.well-known/oauth-protected-resource".length) || "/mcp", search);
        if (!resource) send(404, { error: "Not found" });
        else send(200, { resource, authorization_servers: [publicUrl], scopes_supported: [SCOPE], bearer_methods_supported: ["header"], resource_name: "Memory Crystal" });
      } else if (path === "/.well-known/oauth-authorization-server") {
        send(200, authorizationServerMetadata(publicUrl));
      } else if (path === "/oauth/consent") {
        reply(consent(req, res, send));
      } else if (path === "/oauth/apps") {
        reply(apps(req, res, send));
      } else {
        reply(relay(req, res, path, send));
      }
      return true;
    },

    async tokenWorks(header) {
      const token = /^Bearer +(\S+)$/i.exec(header ?? "")?.[1];
      if (!publicUrl || !token?.startsWith(ACCESS_PREFIX)) return false;
      const info = await backendCall("token-info", { method: "GET", token });
      if (info.status === 401 || info.status === 404) return false;
      if (info.status !== 200) throw new Error(`token check answered ${info.status}`);
      if (info.body?.active !== true || typeof info.body.resource !== "string") return false;
      return new URL(info.body.resource).origin === publicUrl;
    },
  };
}
