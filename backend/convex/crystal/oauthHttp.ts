import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { httpAction } from "../_generated/server";
import { isOrdinaryApiKeyRecord } from "./httpAuth";
import {
  ACCESS_PREFIX, ACCESS_TOKEN_TTL_MS, cimdAllowed, CIMD_HOSTS, CIMD_MAX_BYTES, CIMD_TIMEOUT_MS, CLIENT_PREFIX, defaultResource,
  grantedScope, isCimdClientId, oauthConfig, ownResource, parseCimdDocument, parseRegistration, randomSecret, redirectMatches,
  REFRESH_PREFIX, s256, sha256Hex, validChallenge, validVerifier, type OAuthConfig,
} from "./oauthRules.helper";

const NO_STORE = { "cache-control": "no-store", pragma: "no-cache" };
const MAX_FORM_BYTES = 8 * 1024;

function json(body: unknown, status = 200, headers: Record<string, string> = {}) {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...NO_STORE, ...headers } });
}

function oauthError(error: string, description: string, retryAfterSec?: number) {
  const status = error === "invalid_client" ? 401 : error === "temporarily_unavailable" ? 429 : 400;
  return json({ error, error_description: description }, status, retryAfterSec ? { "retry-after": String(retryAfterSec) } : {});
}

const notFound = () => json({ error: "Not found" }, 404);

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, (char) => `&#${char.charCodeAt(0)};`);

function invalidLinkPage(reason: string) {
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign-in link not valid</title><style>body{margin:0;font:16px/1.6 system-ui,sans-serif;background:#0D1820;color:#E8F0F8}main{max-width:560px;margin:0 auto;padding:64px 20px}p{color:#7A9AB5}</style></head>
<body><main><h1>This sign-in link is not valid</h1><p>${escapeHtml(reason)}</p><p>Go back to the app and connect again.</p></main></body></html>`;
  return new Response(html, {
    status: 400,
    headers: {
      "content-type": "text/html; charset=utf-8", ...NO_STORE, "x-frame-options": "DENY", "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'",
    },
  });
}

function singleParams(params: URLSearchParams): Map<string, string> | null {
  const out = new Map<string, string>();
  for (const [name, value] of params) {
    if (out.has(name)) return null;
    out.set(name, value);
  }
  return out;
}

async function readCapped(response: Response, maxBytes: number): Promise<string | null> {
  const reader = response.body?.getReader();
  if (!reader) return null;
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
}

async function fetchCimd(clientId: string) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), CIMD_TIMEOUT_MS);
  try {
    const response = await fetch(clientId, { redirect: "manual", signal: controller.signal, headers: { accept: "application/json" } });
    const text = response.status === 200 ? await readCapped(response, CIMD_MAX_BYTES) : null;
    if (text === null) return { error: "The client ID document could not be read." };
    return parseCimdDocument(clientId, JSON.parse(text));
  } catch {
    return { error: "The client ID document could not be read." };
  } finally {
    clearTimeout(timer);
  }
}

type Client = { clientName?: string; clientHost?: string; redirectUris: string[] };

async function resolveClient(ctx: ActionCtx, clientId: string): Promise<Client | { error: string }> {
  if (isCimdClientId(clientId)) {
    if (!cimdAllowed(clientId)) {
      return { error: `This server reads client ID documents only from ${CIMD_HOSTS.join(" and ")}. Other apps register at the registration endpoint.` };
    }
    const admitted = await ctx.runMutation(internal.crystal.oauth.admitAuthorize, { kind: "cimd" });
    if (!admitted.ok) return { error: admitted.description };
    const document = await fetchCimd(clientId);
    return "error" in document ? document : { ...document, clientHost: new URL(clientId).hostname };
  }
  const client = clientId.startsWith(CLIENT_PREFIX) ? await ctx.runQuery(internal.crystal.oauth.getClient, { clientId }) : null;
  if (!client) return { error: "This app is not registered here, or its registration expired. Connect it again." };
  const admitted = await ctx.runMutation(internal.crystal.oauth.admitAuthorize, { kind: "registered" });
  return admitted.ok ? client : { error: admitted.description };
}

export const oauthRegister = httpAction(async (ctx, request) => {
  if (!oauthConfig()) return notFound();
  if (!/^application\/json\b/i.test(request.headers.get("content-type") ?? "")) return oauthError("invalid_client_metadata", "Send the registration as application/json.");
  const text = await request.text();
  let body: unknown;
  try {
    body = text.length <= MAX_FORM_BYTES ? JSON.parse(text) : null;
  } catch {
    body = null;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return oauthError("invalid_client_metadata", "The registration must be a JSON object of at most 8 KB.");
  const registration = parseRegistration(body as Record<string, unknown>);
  if ("error" in registration) {
    return oauthError(/redirect/.test(registration.error) ? "invalid_redirect_uri" : "invalid_client_metadata", registration.error);
  }
  const clientId = randomSecret(CLIENT_PREFIX);
  const stored = await ctx.runMutation(internal.crystal.oauth.registerClient, { clientId, ...registration });
  if (!stored.ok) return oauthError(stored.error, stored.description, stored.retryAfterSec);
  return json({
    client_id: clientId,
    client_id_issued_at: stored.issuedAt,
    ...(registration.clientName && { client_name: registration.clientName }),
    redirect_uris: registration.redirectUris,
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    token_endpoint_auth_method: "none",
  }, 201);
});

export const oauthAuthorize = httpAction(async (ctx, request) => {
  const config = oauthConfig();
  if (!config) return notFound();
  const params = singleParams(new URL(request.url).searchParams);
  if (!params) return invalidLinkPage("A parameter appears more than once.");
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  if (!clientId || clientId.length > 2000) return invalidLinkPage("client_id is missing.");
  if (!redirectUri) return invalidLinkPage("redirect_uri is missing.");
  const state = params.get("state");
  if (state && state.length > 2048) return invalidLinkPage("state is longer than 2048 characters.");
  if (params.get("response_type") !== "code") return invalidLinkPage("Only response_type=code is supported.");
  if (params.get("code_challenge_method") !== "S256") return invalidLinkPage("PKCE is required, with code_challenge_method=S256.");
  const challenge = params.get("code_challenge");
  if (!validChallenge(challenge)) return invalidLinkPage("code_challenge must be a 43-character S256 value.");
  const asked = params.get("resource");
  const resource = asked === undefined || asked === null ? defaultResource(config) : ownResource(config, asked);
  if (!resource) return invalidLinkPage("resource is not this server's MCP address.");
  const client = await resolveClient(ctx, clientId);
  if ("error" in client) return invalidLinkPage(client.error);
  if (!redirectMatches(client.redirectUris, redirectUri)) return invalidLinkPage("redirect_uri is not one this app registered.");

  const requestId = randomSecret("");
  await ctx.runMutation(internal.crystal.oauth.createRequest, {
    requestHash: await sha256Hex(requestId), clientId, clientName: client.clientName, clientHost: client.clientHost,
    redirectUri, codeChallenge: challenge, state: state ?? undefined, scope: grantedScope(params.get("scope") ?? undefined), resource,
  });
  const consent = new URL(config.consentUrl);
  consent.searchParams.set("request", requestId);
  return new Response(null, { status: 302, headers: { location: consent.href, ...NO_STORE, "referrer-policy": "no-referrer" } });
});

async function readForm(request: Request): Promise<Map<string, string> | string> {
  if (!/^application\/x-www-form-urlencoded\b/i.test(request.headers.get("content-type") ?? "")) return "Send the request as application/x-www-form-urlencoded.";
  const text = await request.text();
  if (text.length > MAX_FORM_BYTES) return "The request is too large.";
  return singleParams(new URLSearchParams(text)) ?? "A parameter appears more than once.";
}

function tokenAnswer(accessToken: string, refreshToken: string, scope: string) {
  return json({ access_token: accessToken, token_type: "Bearer", expires_in: ACCESS_TOKEN_TTL_MS / 1000, refresh_token: refreshToken, scope });
}

const ALLOWED_REFRESH_SCOPES = new Set(["memory", "offline_access"]);

export const oauthToken = httpAction(async (ctx, request) => {
  if (!oauthConfig()) return notFound();
  const form = await readForm(request);
  if (typeof form === "string") return oauthError("invalid_request", form);
  if (request.headers.get("authorization") || form.has("client_secret") || form.has("client_assertion")) {
    return oauthError("invalid_client", "Clients here are public: send client_id and PKCE, no secret or assertion.");
  }
  const clientId = form.get("client_id");
  if (!clientId) return oauthError("invalid_request", "client_id is required.");
  const resource = form.get("resource");
  const accessToken = randomSecret(ACCESS_PREFIX);
  const refreshToken = randomSecret(REFRESH_PREFIX);
  const hashes = { accessHash: await sha256Hex(accessToken), refreshHash: await sha256Hex(refreshToken), clientId, resource };

  const grantType = form.get("grant_type");
  if (grantType === "authorization_code") {
    const code = form.get("code");
    const verifier = form.get("code_verifier");
    if (!code) return oauthError("invalid_request", "code is required.");
    if (!validVerifier(verifier)) return oauthError("invalid_request", "code_verifier is required: 43 to 128 unreserved characters.");
    const result = await ctx.runMutation(internal.crystal.oauth.exchangeCode, {
      ...hashes, codeHash: await sha256Hex(code), challenge: await s256(verifier), redirectUri: form.get("redirect_uri"),
    });
    return result.ok ? tokenAnswer(accessToken, refreshToken, result.scope) : oauthError(result.error, result.description, result.retryAfterSec);
  }
  if (grantType === "refresh_token") {
    const presented = form.get("refresh_token");
    if (!presented) return oauthError("invalid_request", "refresh_token is required.");
    const scope = form.get("scope");
    if (scope !== undefined && !scope.split(" ").filter(Boolean).every((item) => ALLOWED_REFRESH_SCOPES.has(item))) {
      return oauthError("invalid_scope", "Only the scope memory was granted.");
    }
    const result = await ctx.runMutation(internal.crystal.oauth.refreshTokens, { ...hashes, presentedHash: await sha256Hex(presented) });
    return result.ok ? tokenAnswer(accessToken, refreshToken, result.scope) : oauthError(result.error, result.description, result.retryAfterSec);
  }
  return oauthError("unsupported_grant_type", "grant_type must be authorization_code or refresh_token.");
});

function bearer(request: Request): string | null {
  const match = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  return match ? match[1] : null;
}

export const oauthTokenInfo = httpAction(async (ctx, request) => {
  if (!oauthConfig()) return notFound();
  const token = bearer(request);
  const info = token?.startsWith(ACCESS_PREFIX) ? await ctx.runQuery(internal.crystal.oauth.tokenInfo, { tokenHash: await sha256Hex(token) }) : null;
  if (!info) return json({ error: "invalid_token" }, 401);
  return json({ active: true, sub: info.subject, resource: info.resource, scope: info.scope, client_id: info.clientId, exp: Math.floor(info.expiresAt / 1000) });
});

async function owner(ctx: ActionCtx, request: Request): Promise<{ userId: string; config: OAuthConfig } | null> {
  const config = oauthConfig();
  const token = bearer(request);
  if (!config || process.env.CRYSTAL_BACKEND !== "local" || !token) return null;
  const keyRecord = await ctx.runQuery(internal.crystal.mcp.getApiKeyRecord, { keyHash: await sha256Hex(token) });
  if (!keyRecord || "oauthGrant" in keyRecord || !keyRecord.active || typeof keyRecord.userId !== "string") return null;
  if (keyRecord.expiresAt && keyRecord.expiresAt < Date.now()) return null;
  if (!isOrdinaryApiKeyRecord(keyRecord)) return null;
  return { userId: keyRecord.userId, config };
}

async function jsonBody(request: Request): Promise<Record<string, unknown>> {
  try {
    const body = await request.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body : {};
  } catch {
    return {};
  }
}

export const oauthOwnerConsent = httpAction(async (ctx, request) => {
  const who = await owner(ctx, request);
  if (!who) return notFound();
  const body = await jsonBody(request);
  const requestId = typeof body.request === "string" ? body.request : "";
  if (body.action === "open") return json(await ctx.runMutation(internal.crystal.oauth.ownerOpenConsent, { userId: who.userId, request: requestId }));
  if (body.action === "approve" || body.action === "deny") {
    return json(await ctx.runMutation(internal.crystal.oauth.ownerDecideConsent, {
      userId: who.userId, request: requestId, consentToken: typeof body.consentToken === "string" ? body.consentToken : "", approve: body.action === "approve",
    }));
  }
  return json({ error: "action must be open, approve or deny" }, 400);
});

export const oauthOwnerApps = httpAction(async (ctx, request) => {
  const who = await owner(ctx, request);
  if (!who) return notFound();
  if (request.method === "GET") return json({ apps: await ctx.runQuery(internal.crystal.oauth.ownerConnectedApps, { userId: who.userId }) });
  const body = await jsonBody(request);
  const disconnected = typeof body.id === "string" && await ctx.runMutation(internal.crystal.oauth.ownerDisconnectApp, { userId: who.userId, id: body.id });
  return json({ disconnected }, disconnected ? 200 : 404);
});
