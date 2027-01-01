import express, { type ErrorRequestHandler, type Express, type Request, type Response } from "express";

export const OAUTH_SCOPE = "memory";
export const ACCESS_TOKEN_PREFIX = "mcat_";
const MCP_PATHS = ["/mcp", "/mcp/"];
const TOOL_MODES = ["hybrid", "classic"];
const LOOPBACK_HOSTS = ["127.0.0.1", "localhost", "[::1]"];
const BACKEND_TIMEOUT_MS = 10_000;
const PASSED_BACK = ["content-type", "cache-control", "pragma", "location", "retry-after", "referrer-policy", "x-frame-options", "content-security-policy"];

export function oauthIssuer(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env.MEMORY_CRYSTAL_OAUTH_ISSUER?.trim();
  if (!value) return undefined;
  let url: URL | undefined;
  try {
    url = new URL(value);
  } catch {
    url = undefined;
  }
  const local = url?.protocol === "http:" && LOOPBACK_HOSTS.includes(url.hostname);
  if (!url || (url.protocol !== "https:" && !local) || url.username || url.password || url.search || url.hash || !/^https?:\/\/[^/]+\/?$/.test(value)) {
    throw new Error("MEMORY_CRYSTAL_OAUTH_ISSUER must be this server's public origin, such as https://mcp.example.com, with no path.");
  }
  return url.origin;
}

export function resourceFor(issuer: string, path: string, query: URLSearchParams): string | undefined {
  if (!MCP_PATHS.includes(path)) return undefined;
  const modes = query.getAll("tool_mode");
  if (modes.length > 1 || [...query.keys()].some((key) => key !== "tool_mode")) return undefined;
  const mode = modes[0]?.trim().toLowerCase();
  if (mode !== undefined && !TOOL_MODES.includes(mode)) return undefined;
  return `${issuer}${path}${mode ? `?tool_mode=${mode}` : ""}`;
}

export function challenge(issuer: string, req: Request, error?: "invalid_token"): string {
  const url = new URL(req.originalUrl, "http://localhost");
  const resource = resourceFor(issuer, url.pathname, url.searchParams) ?? `${issuer}/mcp`;
  const resourceUrl = new URL(resource);
  const metadata = `${issuer}/.well-known/oauth-protected-resource${resourceUrl.pathname}${resourceUrl.search}`;
  return `Bearer ${error ? `error="${error}", ` : ""}resource_metadata="${metadata}", scope="${OAUTH_SCOPE}"`;
}

export function protectedResourceMetadata(issuer: string, resource: string) {
  return {
    resource,
    authorization_servers: [issuer],
    scopes_supported: [OAUTH_SCOPE],
    bearer_methods_supported: ["header"],
    resource_name: "Memory Crystal",
  };
}

export function authorizationServerMetadata(issuer: string) {
  return {
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    scopes_supported: [OAUTH_SCOPE],
    response_types_supported: ["code"],
    response_modes_supported: ["query"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    token_endpoint_auth_methods_supported: ["none"],
    code_challenge_methods_supported: ["S256"],
    client_id_metadata_document_supported: true,
    authorization_response_iss_parameter_supported: true,
  };
}

export type TokenCheck = { ok: true; subject: string } | { ok: false };

export async function checkAccessToken(apiBase: string, issuer: string, token: string): Promise<TokenCheck> {
  const response = await fetch(`${apiBase}/api/oauth/token-info`, {
    headers: { authorization: `Bearer ${token}` },
    signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
  });
  if (response.status === 401 || response.status === 404) return { ok: false };
  if (!response.ok) throw new Error(`token check answered ${response.status}`);
  const info = (await response.json()) as { active?: unknown; sub?: unknown; resource?: unknown };
  if (info.active !== true || typeof info.sub !== "string" || typeof info.resource !== "string") return { ok: false };
  let origin: string;
  try {
    origin = new URL(info.resource).origin;
  } catch {
    return { ok: false };
  }
  return origin === issuer ? { ok: true, subject: info.sub } : { ok: false };
}

const noStore = (res: Response) => res.set("cache-control", "no-store");

export function mountOAuth(app: Express, issuer: string, apiBase: () => string) {
  const prm = (req: Request, res: Response) => {
    const url = new URL(req.originalUrl, "http://localhost");
    const path = url.pathname.slice("/.well-known/oauth-protected-resource".length) || "/mcp";
    const resource = resourceFor(issuer, path, url.searchParams);
    if (!resource) {
      res.status(404).json({ error: "Not found" });
      return;
    }
    res.set("cache-control", "public, max-age=300").json(protectedResourceMetadata(issuer, resource));
  };
  app.get("/.well-known/oauth-protected-resource", prm);
  app.get("/.well-known/oauth-protected-resource/*path", prm);
  app.get("/.well-known/oauth-authorization-server", (_req, res) => {
    res.set("cache-control", "public, max-age=300").json(authorizationServerMetadata(issuer));
  });

  const relay = (target: string) => async (req: Request, res: Response) => {
    const query = new URL(req.originalUrl, "http://localhost").search;
    const body = req.method === "POST" && Buffer.isBuffer(req.body) ? req.body : undefined;
    try {
      const answer = await fetch(`${apiBase()}/api/oauth/${target}${query}`, {
        method: req.method,
        headers: body ? { "content-type": req.header("content-type") ?? "application/octet-stream" } : {},
        body,
        redirect: "manual",
        signal: AbortSignal.timeout(BACKEND_TIMEOUT_MS),
      });
      res.status(answer.status);
      for (const name of PASSED_BACK) {
        const value = answer.headers.get(name);
        if (value) res.set(name, value);
      }
      res.send(Buffer.from(await answer.arrayBuffer()));
    } catch {
      console.error(`[oauth] ${target} could not reach the backend`);
      noStore(res).status(503).json({ error: "temporarily_unavailable", error_description: "Sign-in is not available right now. Try again shortly." });
    }
  };
  const raw = express.raw({ type: () => true, limit: "16kb" });
  app.get("/oauth/authorize", relay("authorize"));
  app.post("/oauth/token", raw, relay("token"));
  app.post("/oauth/register", raw, relay("register"));
  app.use("/oauth", ((error, _req, res, next) => {
    if (res.headersSent) return next(error);
    noStore(res).status(error?.type === "entity.too.large" ? 413 : 400).json({ error: "invalid_request", error_description: "The request body could not be read." });
  }) as ErrorRequestHandler);
}
