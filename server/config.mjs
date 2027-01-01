// Settings of the server container, read once from the environment.
import { isAbsolute, join } from "node:path";
import { DEFAULT_DAILY_LIMIT } from "./provider-proxy.mjs";

/**
 * Loopback ports inside the container. Only the gateway's PORT is ever reachable from outside. The database calls the model at
 * `ollama`, where the model queue listens: each volume records that address, and refuses to start with another one.
 */
export const INTERNAL_PORTS = Object.freeze({ backend: 3210, site: 3211, bridge: 3100, ollama: 11434, model: 11435, provider: 11436 });
export const MIN_KEY_LENGTH = 32;
const TOOL_MODES = ["classic", "hybrid"];

export class ConfigError extends Error {}

/** The origin a browser would send for `value` (scheme, host, port), or null when `value` is not one. */
export function normalizeOrigin(value) {
  try {
    const url = new URL(String(value).trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url.origin : null;
  } catch {
    return null;
  }
}

/** Browser origins besides the server's own that may use the MCP address, comma separated. */
function readAllowedOrigins(value = "") {
  const origins = [];
  for (const entry of value.split(",").map((item) => item.trim()).filter(Boolean)) {
    const origin = normalizeOrigin(entry);
    // Nothing but scheme, host and port: a path, query or user name would never match what a browser sends.
    if (!origin || entry.includes("*") || new URL(entry).href !== `${origin}/`) {
      throw new ConfigError(`MEMORY_CRYSTAL_ALLOWED_ORIGINS takes origins such as https://app.example.com, separated by commas: no paths and no wildcards.`);
    }
    if (!origins.includes(origin)) origins.push(origin);
  }
  return origins;
}

function readPublicUrl(value, publicDomain) {
  const given = value?.trim();
  if (!given) return publicDomain ? `https://${publicDomain.toLowerCase()}` : null;
  const origin = normalizeOrigin(given);
  const local = origin !== null && ["localhost", "127.0.0.1", "[::1]"].includes(new URL(origin).hostname);
  if (!origin || new URL(given).href !== `${origin}/` || (!origin.startsWith("https://") && !local)) {
    throw new ConfigError("MEMORY_CRYSTAL_PUBLIC_URL takes this server's public address, such as https://memory.example.com: https, no path.");
  }
  return origin;
}

export function readConfig(env = process.env) {
  const apiKey = env.MEMORY_CRYSTAL_API_KEY?.trim() ?? "";
  // Never echo the value: a rejected key is still a secret.
  if (!/^[\x21-\x7e]+$/.test(apiKey) || apiKey.length < MIN_KEY_LENGTH || apiKey.length > 512) {
    throw new ConfigError(`Set MEMORY_CRYSTAL_API_KEY to a random secret of at least ${MIN_KEY_LENGTH} characters without spaces (for example: openssl rand -hex 32).`);
  }
  const port = Number(env.PORT || 8080);
  if (!Number.isInteger(port) || port < 1 || port > 65535 || Object.values(INTERNAL_PORTS).includes(port)) {
    throw new ConfigError(`PORT must be a free port from 1 to 65535, not one used inside the container (${Object.values(INTERNAL_PORTS).join(", ")}).`);
  }
  const dataDir = env.DATA_DIR || "/data";
  const publicDomain = env.RAILWAY_PUBLIC_DOMAIN || env.RENDER_EXTERNAL_HOSTNAME || "";
  if (!isAbsolute(dataDir)) throw new ConfigError("DATA_DIR must be an absolute path.");
  const toolMode = env.CRYSTAL_TOOL_MODE?.trim().toLowerCase() || null;
  const extractionKey = env.OPENROUTER_API_KEY?.trim() ?? "";
  const dailyLimit = env.MEMORY_CRYSTAL_EXTRACTION_DAILY_LIMIT?.trim() || String(DEFAULT_DAILY_LIMIT);
  if (!/^[1-9]\d{0,5}$/.test(dailyLimit)) throw new ConfigError("MEMORY_CRYSTAL_EXTRACTION_DAILY_LIMIT must be a whole number from 1 to 999999.");
  if (toolMode && !TOOL_MODES.includes(toolMode)) throw new ConfigError(`CRYSTAL_TOOL_MODE must be ${TOOL_MODES.join(" or ")}.`);
  return {
    apiKey,
    port,
    home: join(dataDir, "memorycrystal"),
    cacheDir: join(dataDir, "convex-backend"),
    publicDomain: /^[A-Za-z0-9.-]{1,253}$/.test(publicDomain) ? publicDomain : null,
    publicUrl: readPublicUrl(env.MEMORY_CRYSTAL_PUBLIC_URL, /^[A-Za-z0-9.-]{1,253}$/.test(publicDomain) ? publicDomain : null),
    toolMode,
    extraction: !extractionKey
      ? { key: null, problem: null }
      : /^sk-or-[\x21-\x7e]{1,500}$/.test(extractionKey)
        ? { key: extractionKey, problem: null, dailyLimit: Number(dailyLimit) }
        : { key: null, problem: "OPENROUTER_API_KEY is not an OpenRouter key, which starts with sk-or-" },
    allowedOrigins: readAllowedOrigins(env.MEMORY_CRYSTAL_ALLOWED_ORIGINS),
    // Set by the Dockerfile. Leftover run records are only cleared when a dead container proves their processes are gone.
    container: env.MEMORY_CRYSTAL_CONTAINER === "1",
  };
}
