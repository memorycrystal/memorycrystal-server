// The only listener reachable from outside. It checks the owner's key, then forwards to the MCP bridge or to an allow-listed
// part of the Memory Crystal API with the internal token in its place. Everything else, above all the database's admin port, stays private.
import { createHash, timingSafeEqual } from "node:crypto";
import { createServer, request } from "node:http";
import { ASSET_READ_PATH, assetLinks, fileHeaders, hasSignature, storagePath } from "./asset-links.mjs";
import { INTERNAL_PORTS, normalizeOrigin } from "./config.mjs";
import { challenge, createOAuth, isAccessToken } from "./oauth.mjs";
import { renderPage } from "./page.mjs";

const MB = 1024 * 1024;
/** What each service takes in one request. */
const MAX_BODY_BYTES = { bridge: MB, site: 20 * MB };
const UPSTREAM_IDLE_MS = 120_000;
/** Hosting proxies reuse idle connections. Node closes one after 5 s by default, and a request sent at that moment is lost as a 502. */
const KEEP_ALIVE_MS = 120_000;
/** How much of a refused upload is still read, and for how long, so that the client gets to see the reason. */
const DISCARD_BYTES = 100 * 1024 * 1024;
const DISCARD_MS = 20_000;
const REFUSAL_DISCARD_BYTES = 20 * 1024 * 1024;
const REFUSAL_DISCARD_MS = 2_000;
const METHODS = new Set(["GET", "POST", "PUT", "PATCH", "DELETE"]);
const MCP_METHODS = new Set(["POST"]);
const ASSET_METHODS = new Set(["GET"]);
const READ_URL_PATH = "/api/mcp/asset/read-url";
const MAX_READ_URL_ANSWER_BYTES = 64 * 1024;
/** Answers hold private memories: no cache may keep one, and no browser may read one as a page. */
const PRIVATE = { "cache-control": "no-store", "x-content-type-options": "nosniff" };

/** Every backend route a client may use. Billing, sign-in, telemetry and email routes, and those that return loopback URLs, are left out. */
const MCP_API = new Set([
  "asset", "asset/delete", "asset/metadata", "asset/read-url", "asset/retry", "asset/upload", "auth", "capture", "checkpoint", "delete-messages", "edit", "edit-if-unchanged",
  "forget", "health", "log", "memory", "memory-health", "memory-health/run", "metric", "rate-limit-check",
  "recall", "recent-messages", "reflect", "search-messages", "session", "snapshot", "stats", "supercede", "supersede", "trace",
  "triggers", "turn", "update", "wake", "whoami",
].map((name) => `/api/mcp/${name}`));
const ACCOUNT_MOVE = new Set(["summary", "export", "import", "import/check", "import/file"].map((name) => `/api/account/${name}`));
const API_TREES = ["/api/knowledge-bases", "/api/research"];
const LOOPBACK_IN_TREES = /^\/api\/research\/artifacts\/(?:upload-url|[^/]+\/read)(?:\/|$)/;

/** The MCP address, and two forms of it that apps and older setup instructions use. The bridge itself only knows `/mcp`. */
const MCP_PATHS = new Set(["/mcp", "/mcp/", "/api/mcp", "/api/mcp/"]);

/** `"bridge"`, `"site"`, `"asset"` or null. Only plain paths match: no escapes, empty segments or dot segments reach a backend. */
export function routeFor(path) {
  if (!/^(\/[A-Za-z0-9_~:-][A-Za-z0-9_.~:-]*)+\/?$/.test(path)) return null;
  if (MCP_PATHS.has(path)) return "bridge";
  if (ASSET_READ_PATH.test(path)) return "asset";
  if (MCP_API.has(path) || ACCOUNT_MOVE.has(path) || path === "/api/memories") return "site";
  if (LOOPBACK_IN_TREES.test(path)) return null;
  return API_TREES.some((tree) => path === tree || path.startsWith(`${tree}/`)) ? "site" : null;
}

const FORWARDED = new Set(["accept", "content-type", "content-length", "last-event-id", "user-agent", "idempotency-key", "mcp-protocol-version", "mcp-session-id"]);
const DROPPED_FROM_RESPONSE = new Set([
  "connection", "keep-alive", "proxy-authenticate", "proxy-connection", "te", "trailer", "transfer-encoding", "upgrade",
  "set-cookie", "server", "x-powered-by", "x-memory-crystal-failure",
]);

/** A new header set with only what the services need; cookies, forwarding headers and the owner's key are never passed on. */
export function upstreamHeaders(headers, host, token) {
  const out = { host, authorization: `Bearer ${token}` };
  for (const [name, value] of Object.entries(headers)) if (FORWARDED.has(name) || name.startsWith("x-crystal-")) out[name] = value;
  return out;
}

const sha256 = (value) => createHash("sha256").update(value).digest();

/**
 * `state` is `{ ready, token }`, filled in by the supervisor once every service runs. The gateway listens before that, so the
 * platform sees 503 instead of a refused connection while the first start prepares the database.
 */
export function createGateway({ apiKey, state, publicDomain = null, publicUrl = null, allowedOrigins = [], ports = INTERNAL_PORTS, idleMs = UPSTREAM_IDLE_MS, maxBodyBytes = MAX_BODY_BYTES }) {
  // A host that gives out a public domain serves it over HTTPS only. A server on your own machine may not.
  const fixed = publicDomain ? { ...PRIVATE, "strict-transport-security": "max-age=31536000" } : PRIVATE;
  const expected = sha256(apiKey);
  const links = assetLinks(apiKey);
  const oauth = createOAuth({ apiKey, publicUrl, state, sitePort: ports.site });
  const authorized = (header) => {
    const match = /^Bearer +(\S+)$/i.exec(header ?? "");
    return match !== null && timingSafeEqual(sha256(match[1]), expected); // equal length and constant time
  };

  // A web page that names this server cannot use the owner's key against it (DNS rebinding, MCP transport rules). MCP clients
  // send no Origin. A browser may come from the public domain or a listed origin; without a public domain, also from this machine
  // at the gateway's own port. The Origin must be written exactly as a browser writes it.
  const origins = new Set([...allowedOrigins, ...(publicDomain ? [`https://${publicDomain.toLowerCase()}`] : []), ...(publicUrl ? [publicUrl] : [])]);
  const originAllowed = (origin, localPort) => normalizeOrigin(origin) === origin && (origins.has(origin) ||
    (!publicDomain && ["localhost", "127.0.0.1", "[::1]"].some((host) => origin === normalizeOrigin(`http://${host}:${localPort}`))));

  const server = createServer((req, res) => {
    // Set below for a browser on an allowed origin, so that it may read the MCP answer.
    let cors = {};
    let draining = false;
    const afterBody = (limitMs, limitBytes, then) => {
      draining = true;
      let done = false;
      const finish = () => { if (!done) { done = true; clearTimeout(timer); then(); } };
      const timer = setTimeout(finish, limitMs);
      let dropped = 0;
      req.on("data", (chunk) => { if ((dropped += chunk.length) > limitBytes) finish(); });
      req.on("end", finish);
      res.on("close", () => clearTimeout(timer));
      req.resume();
    };
    const send = (status, body, headers = {}) => {
      if (res.headersSent) return res.destroy();
      const hasBody = Number(req.headers["content-length"] ?? 0) > 0 || req.headers["transfer-encoding"] !== undefined;
      if (!draining && hasBody && !req.complete && req.listenerCount("data") === 0) {
        return afterBody(REFUSAL_DISCARD_MS, REFUSAL_DISCARD_BYTES, () => send(status, body, headers));
      }
      const text = typeof body === "string" ? body : JSON.stringify(body);
      // An unread request body is not worth receiving: answer and close.
      const close = req.complete || req.method === "GET" || req.method === "HEAD" ? {} : { connection: "close" };
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), ...fixed, ...cors, ...close, ...headers });
      res.end(req.method === "HEAD" ? undefined : text);
    };
    // Most clients read the answer only after they sent everything, so closing early looks like a broken connection to them.
    // Take the rest and drop it, up to a limit.
    let refused = false;
    let limit;
    const refuseBody = () => {
      refused = true; // from here on nothing else answers this request
      const error = `Request body is too large. The limit is ${Math.floor(limit / MB)} MB.`;
      afterBody(DISCARD_MS, DISCARD_BYTES, () =>
        send(413, target === "bridge" ? { jsonrpc: "2.0", error: { code: -32600, message: error }, id: null } : { error }));
    };
    const [path] = req.url.split("?", 1);
    const search = req.url.slice(path.length);

    if (req.method === "GET" || req.method === "HEAD") {
      const extraction = state.extraction?.() ?? { state: "off", note: null };
      if (path === "/health") {
        return send(state.ready ? 200 : 503, { status: state.ready ? "ok" : "starting", extraction: extraction.state, ...(extraction.note && { extractionNote: extraction.note }) });
      }
      if (path === "/") {
        return send(200, renderPage({ ready: state.ready, publicOrigin: publicUrl ?? (publicDomain && `https://${publicDomain}`), extraction }), {
          "content-type": "text/html; charset=utf-8", "referrer-policy": "no-referrer", "x-frame-options": "DENY",
          "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        });
      }
    }
    if (oauth.handle(req, res, path, send)) return;
    if (path.startsWith("/.well-known/")) return send(404, { error: "Not found" });
    if (req.headers.origin !== undefined && routeFor(path) === "bridge") {
      if (!originAllowed(req.headers.origin, req.socket.localPort)) {
        return send(403, { jsonrpc: "2.0", error: { code: -32000, message: "This Origin may not use the MCP address. The server owner can add it to MEMORY_CRYSTAL_ALLOWED_ORIGINS." }, id: null });
      }
      cors = { "access-control-allow-origin": normalizeOrigin(req.headers.origin), "access-control-expose-headers": "mcp-session-id, mcp-protocol-version", vary: "Origin" };
      // A browser asks first, without the key, whether it may send the key and a JSON body.
      if (req.method === "OPTIONS") {
        res.writeHead(204, {
          ...fixed, ...cors, "access-control-allow-methods": "POST", "access-control-max-age": "600",
          "access-control-allow-headers": "authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id",
        });
        return res.end();
      }
    }
    const target = routeFor(path);
    let upstreamPath = req.url;
    if (target === "asset" && req.method === "GET" && req.headers.authorization === undefined && hasSignature(req.url)) {
      if (!state.ready) return send(503, { error: "Memory Crystal is still starting" }, { "retry-after": "5" });
      const link = links.check(state.token, req.url);
      if (link.status === "invalid") return send(403, { error: "This download link is not valid. Ask for a new one at /api/mcp/asset/read-url." });
      if (link.status === "expired") return send(410, { error: "This download link has expired. Ask for a new one at /api/mcp/asset/read-url." });
      upstreamPath = link.path;
    } else if (!authorized(req.headers.authorization)) {
      const signIn = target === "bridge" && oauth.enabled;
      if (signIn && isAccessToken(req.headers.authorization)) {
        oauth.tokenWorks(req.headers.authorization).then(
          (works) => works
            ? forward(req.headers.authorization.split(/ +/)[1])
            : send(401, { jsonrpc: "2.0", error: { code: -32001, message: "The sign-in has expired or was disconnected. Sign in again." }, id: null }, { "www-authenticate": challenge(publicUrl, path, search, "invalid_token") }),
          () => send(503, { jsonrpc: "2.0", error: { code: -32000, message: "Sign-in could not be checked right now. Try again shortly." }, id: null }, { "retry-after": "5" }),
        );
        return;
      }
      return send(401, { error: "Missing or wrong key. Send the header Authorization: Bearer <MEMORY_CRYSTAL_API_KEY>." }, { "www-authenticate": signIn ? challenge(publicUrl, path, search) : "Bearer" });
    }
    forward(state.token);

    function forward(token) {
      if (!target) return send(404, { error: "Not found" });
      const methods = target === "bridge" ? MCP_METHODS : target === "asset" ? ASSET_METHODS : METHODS;
      if (!methods.has(req.method)) return send(405, { error: target === "bridge" ? "Method not allowed. Send MCP requests with POST." : "Method not allowed" }, { allow: [...methods].join(", ") });
      if (!state.ready) return send(503, { error: "Memory Crystal is still starting" }, { "retry-after": "5" });
      limit = maxBodyBytes[target === "bridge" ? "bridge" : "site"];
      if (Number(req.headers["content-length"] ?? 0) > limit) return refuseBody();

      const port = target === "bridge" ? ports.bridge : ports.site;
      const upstream = request({ host: "127.0.0.1", port, method: req.method, path: target === "bridge" ? `/mcp${req.url.slice(path.length)}` : upstreamPath, headers: upstreamHeaders(req.headers, `127.0.0.1:${port}`, token) });
      upstream.setTimeout(idleMs, () => {
        if (!refused) send(504, { error: "The memory service did not answer in time" });
        upstream.destroy();
      });
      upstream.on("response", (answer) => {
        if (refused || res.headersSent) return answer.resume();
        // The database's own "no such route" page is plain text; API clients expect JSON.
        if (answer.statusCode === 404 && !/json/.test(answer.headers["content-type"] ?? "")) {
          answer.resume();
          return send(404, { error: `Not found: ${req.method} ${path}` });
        }
        // An unexpected error carries a stack trace with paths on this server. It is in the log; the client gets none of it.
        if (answer.statusCode === 500 && target !== "bridge") {
          answer.resume();
          console.error(`[gateway] ${req.method} ${path} answered 500: ${answer.headers["x-memory-crystal-failure"] ?? "no reason given"}`);
          return send(500, { error: "The memory service had an unexpected error. The server log has the details." });
        }
        if (target === "asset" && answer.statusCode >= 300 && answer.statusCode < 400) {
          answer.resume();
          upstream.setTimeout(0);
          const stored = answer.statusCode === 302 ? storagePath(answer.headers.location ?? "", ports.backend) : null;
          if (!stored) {
            console.error(`[gateway] GET ${path} answered ${answer.statusCode} without a storage address`);
            return send(502, { error: "The memory service did not hand out the file" });
          }
          return streamStored(stored);
        }
        if (path === READ_URL_PATH && answer.statusCode === 200) return signReadUrl(answer);
        res.writeHead(answer.statusCode, { ...Object.fromEntries(Object.entries(answer.headers).filter(([name]) => !DROPPED_FROM_RESPONSE.has(name))), ...fixed, ...cors });
        answer.on("error", () => res.destroy());
        answer.pipe(res);
      });
      upstream.on("error", () => { if (!refused && !res.writableEnded) send(502, { error: "The memory service is not available" }); });
      res.on("close", () => upstream.destroy()); // the client left, or the answer is complete

      let received = 0;
      req.on("data", (chunk) => {
        received += chunk.length;
        if (received <= limit || refused) return;
        req.unpipe(upstream);
        refuseBody();
        upstream.destroy();
      });
      req.on("error", () => upstream.destroy());
      req.pipe(upstream);

      function signReadUrl(answer) {
        const chunks = [];
        let size = 0;
        answer.on("data", (chunk) => { if ((size += chunk.length) <= MAX_READ_URL_ANSWER_BYTES) chunks.push(chunk); });
        answer.on("error", () => res.destroy());
        answer.on("end", () => {
          let body = null;
          try { body = size <= MAX_READ_URL_ANSWER_BYTES ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null; } catch { /* refused below */ }
          const url = body?.read?.url;
          if (typeof url !== "string" || !ASSET_READ_PATH.test(url.split("?")[0]) || !url.includes("?")) return send(502, { error: "The memory service gave an unexpected answer" });
          send(200, { ...body, read: { ...body.read, url: links.sign(state.token, url) } });
        });
      }

      function streamStored(stored) {
        const file = request({ host: "127.0.0.1", port: ports.backend, method: "GET", path: stored, headers: { host: `127.0.0.1:${ports.backend}`, ...(req.headers.range && { range: req.headers.range }) } });
        file.setTimeout(idleMs, () => {
          if (!res.headersSent) send(504, { error: "The memory service did not answer in time" });
          file.destroy();
        });
        file.on("response", (bytes) => {
          if (res.headersSent) return bytes.resume();
          if (bytes.statusCode !== 200 && bytes.statusCode !== 206) {
            bytes.resume();
            if (bytes.statusCode === 416) return send(416, { error: "The requested range is not in the file" });
            return send(bytes.statusCode === 404 ? 404 : 502, { error: bytes.statusCode === 404 ? "Not found" : "The memory service did not hand out the file" });
          }
          res.writeHead(bytes.statusCode, { ...fileHeaders(bytes.headers), ...fixed });
          bytes.on("error", () => res.destroy());
          bytes.pipe(res);
        });
        file.on("error", () => { if (!res.headersSent) send(502, { error: "The memory service is not available" }); else res.destroy(); });
        res.on("close", () => file.destroy());
        file.end();
      }
    }
  });
  server.keepAliveTimeout = KEEP_ALIVE_MS;
  server.headersTimeout = 30_000;
  server.requestTimeout = 300_000;
  return server;
}
