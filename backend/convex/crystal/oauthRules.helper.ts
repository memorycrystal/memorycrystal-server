import type { QueryCtx } from "../_generated/server";

export const ACCESS_TOKEN_TTL_MS = 60 * 60 * 1000;
export const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CODE_TTL_MS = 60 * 1000;
export const REQUEST_TTL_MS = 10 * 60 * 1000;
export const UNUSED_CLIENT_TTL_MS = 24 * 60 * 60 * 1000;
export const MAX_GRANTS_PER_USER = 50;
export const USED_REFRESH_TOKENS_KEPT = 10;

export const SCOPE = "memory";
export const SCOPE_TEXT = "Read, save, change and delete your memories, messages and knowledge bases";
export const ACCESS_PREFIX = "mcat_";
export const REFRESH_PREFIX = "mcrt_";
export const CODE_PREFIX = "mcac_";
export const CLIENT_PREFIX = "mcc_";
export const SUBJECT_PREFIX = "oauth_";

export const CIMD_HOSTS = ["claude.ai", "chatgpt.com"];
export const CIMD_MAX_BYTES = 16 * 1024;
export const CIMD_TIMEOUT_MS = 5_000;

const MCP_PATHS = ["/mcp", "/mcp/", "/api/mcp", "/api/mcp/"];
const TOOL_MODES = ["hybrid", "classic"];
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const OAUTH_ROUTES = new Set([
  "/api/mcp/capture", "/api/mcp/checkpoint", "/api/mcp/forget", "/api/mcp/health", "/api/mcp/memory", "/api/mcp/recall",
  "/api/mcp/recent-messages", "/api/mcp/search-messages", "/api/mcp/stats", "/api/mcp/supersede", "/api/mcp/supercede",
  "/api/mcp/trace", "/api/mcp/update", "/api/mcp/wake", "/api/knowledge-bases",
]);

export type OAuthConfig = { issuer: string; consentUrl: string };

export function originOnly(value: string | undefined): string | null {
  if (!value?.trim()) return null;
  try {
    const url = new URL(value.trim());
    const local = url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash) return null;
    if (url.pathname !== "/" || !/^https?:\/\/[^/]+\/?$/.test(value.trim())) return null;
    return url.origin;
  } catch {
    return null;
  }
}

export function oauthConfig(env: Record<string, string | undefined> = process.env): OAuthConfig | null {
  const issuer = originOnly(env.CRYSTAL_OAUTH_ISSUER);
  if (!issuer) return null;
  const web = originOnly(env.CRYSTAL_PUBLIC_WEB_URL) ?? "https://memorycrystal.ai";
  const consent = env.CRYSTAL_OAUTH_CONSENT_URL?.trim() || `${web}/oauth/consent`;
  try {
    const url = new URL(consent);
    const local = url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
    if ((url.protocol !== "https:" && !local) || url.search || url.hash || url.username) return null;
    return { issuer, consentUrl: url.href };
  } catch {
    return null;
  }
}

export function ownResource(config: OAuthConfig, value: string | undefined): string | null {
  if (!value) return null;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.origin !== config.issuer || url.username || url.password || url.hash || !MCP_PATHS.includes(url.pathname)) return null;
  const params = [...url.searchParams];
  if (params.length > 1 || (params.length === 1 && (params[0][0] !== "tool_mode" || !TOOL_MODES.includes(params[0][1])))) return null;
  return `${url.origin}${url.pathname}${params.length ? `?tool_mode=${params[0][1]}` : ""}`;
}

export function defaultResource(config: OAuthConfig): string {
  return `${config.issuer}/mcp`;
}

export function grantedScope(_requested: string | undefined): string {
  return SCOPE;
}

const FORBIDDEN_IN_NAME = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g;

export function displayName(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const name = value.replace(FORBIDDEN_IN_NAME, "").replace(/\s+/g, " ").trim().slice(0, 80);
  return name || undefined;
}

function parseUrl(value: unknown): URL | null {
  if (typeof value !== "string" || value.length > 2000) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

function isLoopbackHttp(url: URL): boolean {
  return url.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
}

export function acceptableRedirect(value: unknown): boolean {
  const url = parseUrl(value);
  if (!url || url.hash || url.username || url.password || String(value).includes("#")) return false;
  return url.protocol === "https:" || isLoopbackHttp(url);
}

export function redirectMatches(registered: readonly string[], requested: string): boolean {
  if (!acceptableRedirect(requested)) return false;
  if (registered.includes(requested)) return true;
  const asked = new URL(requested);
  if (!isLoopbackHttp(asked)) return false;
  return registered.some((entry) => {
    const known = parseUrl(entry);
    return known !== null && isLoopbackHttp(known) && known.hostname === asked.hostname &&
      known.pathname === asked.pathname && known.search === asked.search;
  });
}

export function redirectHost(redirectUri: string): string {
  return new URL(redirectUri).host;
}

export function redirectIsLoopback(redirectUri: string): boolean {
  return isLoopbackHttp(new URL(redirectUri));
}

export function oauthRouteAllowed(bearer: string, requestUrl: string): boolean {
  if (!bearer.startsWith(ACCESS_PREFIX)) return false;
  const { pathname } = new URL(requestUrl);
  return OAUTH_ROUTES.has(pathname) || pathname.startsWith("/api/knowledge-bases/");
}

export type Registration = { clientName?: string; redirectUris: string[] };

export function parseRegistration(body: Record<string, unknown>): Registration | { error: string } {
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10) return { error: "redirect_uris must list 1 to 10 addresses." };
  for (const uri of uris) {
    if (!acceptableRedirect(uri)) return { error: "Every redirect address must use https, or http on localhost or 127.0.0.1, without a fragment." };
  }
  const grants = body.grant_types;
  if (grants !== undefined && (!Array.isArray(grants) || !grants.includes("authorization_code") ||
    grants.some((grant) => grant !== "authorization_code" && grant !== "refresh_token"))) {
    return { error: "grant_types may only be authorization_code and refresh_token." };
  }
  const responses = body.response_types;
  if (responses !== undefined && (!Array.isArray(responses) || responses.some((type) => type !== "code"))) {
    return { error: "response_types may only be code." };
  }
  return { clientName: displayName(body.client_name), redirectUris: [...new Set(uris as string[])] };
}

export function isCimdClientId(clientId: string): boolean {
  return clientId.startsWith("https://");
}

export function cimdAllowed(clientId: string): boolean {
  const url = parseUrl(clientId);
  return url !== null && url.protocol === "https:" && CIMD_HOSTS.includes(url.hostname) && url.port === "" &&
    !url.username && !url.password && !url.hash && url.pathname.length > 1 && url.href === clientId;
}

export type CimdClient = { clientName?: string; redirectUris: string[] };

export function parseCimdDocument(clientId: string, document: unknown): CimdClient | { error: string } {
  if (!document || typeof document !== "object" || Array.isArray(document)) return { error: "The client ID document is not a JSON object." };
  const doc = document as Record<string, unknown>;
  if (doc.client_id !== clientId) return { error: "The client ID document names another client_id." };
  const uris = doc.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || !uris.every((uri) => typeof uri === "string")) {
    return { error: "The client ID document lists no redirect_uris." };
  }
  const methods = Array.isArray(doc.token_endpoint_auth_methods_supported)
    ? doc.token_endpoint_auth_methods_supported
    : [doc.token_endpoint_auth_method ?? "none"];
  if (!methods.includes("none")) return { error: "The client must be able to exchange codes as a public client (token_endpoint_auth_method none)." };
  return { clientName: displayName(doc.client_name), redirectUris: uris as string[] };
}

const PKCE_CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const PKCE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

export function validChallenge(challenge: unknown): challenge is string {
  return typeof challenge === "string" && PKCE_CHALLENGE.test(challenge);
}

export function validVerifier(verifier: unknown): verifier is string {
  return typeof verifier === "string" && PKCE_VERIFIER.test(verifier);
}

export function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function sha256Bytes(value: string): Promise<Uint8Array> {
  return new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)));
}

export async function sha256Hex(value: string): Promise<string> {
  return Array.from(await sha256Bytes(value)).map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

export async function s256(verifier: string): Promise<string> {
  return base64Url(await sha256Bytes(verifier));
}

export function randomSecret(prefix: string): string {
  return prefix + base64Url(crypto.getRandomValues(new Uint8Array(32)));
}

export function redirectWith(redirectUri: string, params: Record<string, string | undefined>): string {
  const url = new URL(redirectUri);
  for (const [name, value] of Object.entries(params)) if (value !== undefined) url.searchParams.set(name, value);
  return url.href;
}

export type AccessRecord = {
  _id: string;
  userId: string;
  active: boolean;
  keyHash: string;
  label: string;
  createdAt: number;
  lastUsedAt: number;
  expiresAt: number;
  capabilities?: undefined;
  oauthGrant: true;
};

type ReadCtx = { db: Pick<QueryCtx["db"], "query"> };

export async function oauthAccessRecord(ctx: ReadCtx, tokenHash: string, now = Date.now()): Promise<AccessRecord | null> {
  const config = oauthConfig();
  if (!config) return null;
  const token = await ctx.db.query("crystalOAuthTokens").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).first();
  if (!token || token.kind !== "access" || token.expiresAt <= now) return null;
  const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", token.subject)).first();
  if (!grant || ownResource(config, grant.resource) === null) return null;
  return {
    _id: grant._id,
    userId: grant.userId,
    active: true,
    keyHash: grant.subject,
    label: `Connected app: ${grant.clientName ?? grant.clientHost}`,
    createdAt: grant.createdAt,
    lastUsedAt: now,
    expiresAt: token.expiresAt,
    oauthGrant: true,
  };
}

export async function oauthSubjectUser(ctx: ReadCtx, subject: string): Promise<string | null> {
  if (!subject.startsWith(SUBJECT_PREFIX)) return null;
  const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", subject)).first();
  return grant?.userId ?? null;
}
