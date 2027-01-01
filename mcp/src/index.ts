#!/usr/bin/env node
import express, { type ErrorRequestHandler, type Request } from "express";
import { createHash } from "node:crypto";
import { pathToFileURL } from "node:url";
import { McpServer, type RegisteredTool } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { hostHeaderValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { channelHintOf, MCP_TOOLS, pickKnowledgeBaseByName, trimRecallMessage, toolInputSchema, trimKnowledgeResponse, trimRememberResponse, trimWriteResponse } from "./contract/toolContract.js";
import { CallToolRequestSchema, ErrorCode, ListToolsRequestSchema, type CallToolResult, type ServerCapabilities } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { redactSecrets, trimMemory, trimMessage, trimRecallResponse } from "./recall-result.js";
import { toTextResult } from "./result.js";
import { mergeHealthServerBuild } from "./buildInfo.js";
import { buildPreflightRecallRequest } from "./preflight-request-body.js";
import { buildWriteRequestBody } from "./write-request-body.js";
import { ACCESS_TOKEN_PREFIX, challenge, checkAccessToken, mountOAuth, oauthIssuer } from "./oauth.js";
import { CODE_MODE_CATALOGUE } from "./contract/codeModeCatalogue.generated.js";
import {
  createHybridTools,
  hostCallRequest,
  HYBRID_CLASSIC_TOOLS,
  hybridDescription,
  inHostCall,
  HYBRID_TOOLS,
  executeTimeLimits,
  resolveToolMode,
  SERVER_INSTRUCTIONS,
  structuredToolResult,
  type ToolMode,
} from "./codemode/hybrid.js";

type ApiRequestOptions = {
  method?: "GET" | "POST" | "PATCH" | "DELETE";
  path: string;
  apiKey?: string;
  body?: unknown;
  /** Hybrid admission only; host calls take theirs from hostCallRequest. */
  signal?: AbortSignal;
};

const DEFAULT_API_URL: string | undefined = undefined;
const DEFAULT_PORT = 3100;

// Default number of memories to surface when the caller omits `limit`. Bumped
// 10 -> 12 per the fleet-wide defaults (operator-validated 12x800 in
// production); the hard ceiling (max 20 in the schema) is unchanged.
const DEFAULT_RECALL_LIMIT = 12;

function toolErrorResult(message: string) {
  return { isError: true, content: [{ type: "text" as const, text: message }] };
}

/**
 * Resolve the agentId to forward to the backend for scoped KB visibility.
 * Order: explicit arg -> env override (MEMORY_CRYSTAL_AGENT_ID / CRYSTAL_AGENT_ID)
 * -> derived from the channel prefix (before the first `:`) -> undefined.
 * Peer-scoped callers pass only a channel like `"peerCoach:<peerId>"`; deriving
 * the agentId here lets them still hit agent-scoped KBs. The backend has a guard
 * so omission still works.
 */
function resolveAgentId(explicit?: string, channel?: string): string | undefined {
  const trimmedExplicit = explicit?.trim();
  if (trimmedExplicit) return trimmedExplicit;

  const envAgentId =
    process.env.MEMORY_CRYSTAL_AGENT_ID?.trim() || process.env.CRYSTAL_AGENT_ID?.trim();
  if (envAgentId) return envAgentId;

  const prefix = channel?.trim().split(":", 1)[0]?.trim();
  return prefix ? prefix : undefined;
}

function getApiBaseUrl(): string {
  const url = process.env.MEMORY_CRYSTAL_API_URL || DEFAULT_API_URL;
  if (!url) {
    throw new Error("MEMORY_CRYSTAL_API_URL environment variable is required");
  }
  return url.replace(/\/+$/, "");
}

function getApiKeyFromRequest(req: Request): string | undefined {
  const authHeader = req.header("authorization") || req.header("Authorization");

  if (authHeader) {
    const [scheme, token] = authHeader.split(/\s+/, 2);
    if (scheme?.toLowerCase() === "bearer" && token?.trim()) {
      return token.trim();
    }
  }

  return undefined;
}

async function callMemoryCrystalApi<T>({ method = "POST", path, apiKey, body, signal }: ApiRequestOptions): Promise<T> {
  if (!apiKey) {
    throw new Error(
      "Missing API key. Send Authorization: Bearer <key>."
    );
  }

  const hasBody = method !== "GET" && method !== "DELETE";
  const response = await fetch(`${getApiBaseUrl()}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${apiKey}`,
      ...(hasBody ? { "Content-Type": "application/json" } : {}),
    },
    body: hasBody ? JSON.stringify(body ?? {}) : undefined,
    // Code Mode host calls may request only their declared route, and are aborted when their
    // execution ends. Classic calls get no signal.
    signal: hostCallRequest(method, path) ?? signal,
  });

  const rawText = await response.text();
  let payload: unknown = null;

  if (rawText) {
    try {
      payload = JSON.parse(rawText);
    } catch {
      payload = rawText;
    }
  }

  if (response.status >= 500) {
    const reason = response.headers.get("x-memory-crystal-failure");
    console.error(`[memory-crystal] ${method} ${path.split("?")[0]} answered ${response.status}${reason ? `: ${reason}` : ""}`);
  }
  if (!response.ok) {
    const message =
      typeof payload === "object" && payload !== null && "error" in payload
        ? String((payload as { error: unknown }).error)
        : `${response.status} ${response.statusText}`;
    // The same answer for a wrong ID and for a memory in a channel, so that a caller cannot probe other channels.
    const hint = message === "Memory not found" ? ". If it was saved with a channel, pass the same channel." : "";
    throw new Error(`Memory Crystal API error (${response.status}): ${message}${hint}`);
  }

  return payload as T;
}

function normalizeKnowledgeBaseAgentIds(values: unknown): string[] {
  if (!Array.isArray(values)) return [];
  return Array.from(new Set(values
    .filter((value): value is string => typeof value === "string")
    .map((value) => value.trim())
    .filter(Boolean)));
}

function withQuery(path: string, params: Record<string, string | number | boolean | undefined>) {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined) continue;
    search.set(key, String(value));
  }
  const query = search.toString();
  return query ? `${path}?${query}` : path;
}

/**
 * A backend response that must carry these lists. In an execute host call (ILL-1649) a response
 * without one is an error, not an empty result. Classic calls are unchanged.
 */
function requireLists<T>(raw: T, kind: string, ...keys: string[]): T {
  if (inHostCall() && !keys.every((key) => Array.isArray((raw as Record<string, unknown> | null)?.[key]))) {
    throw new Error(`Memory Crystal returned an unexpected ${kind} response.`);
  }
  return raw;
}

/** A recall-family backend response; whyDidWe must not fall back on a malformed one. */
function recallResponse(raw: unknown): unknown {
  return requireLists(raw, "recall", "memories");
}

/** Wrong arguments in words: one "path: message" for each of the first five. */
function describeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 5).map((issue) => `${issue.path.join(".") || "arguments"}: ${issue.message}`).join("; ");
}

/**
 * Unknown arguments are ignored, not refused, so a client with an older tool list keeps working. The caller is told in a
 * second text block, because a misspelt filter would otherwise look like an unfiltered result.
 */
function withIgnoredArguments(result: CallToolResult, args: unknown, accepted: unknown, known: string[], unused: string[] = []): CallToolResult {
  const ignored = droppedKeys(args, accepted);
  const given = (accepted ?? {}) as Record<string, unknown>;
  const notUsed = unused.filter((key) => given[key] !== undefined);
  if (ignored.length === 0 && notUsed.length === 0) return result;
  const names = ignored.slice(0, 10).map((key) => key.slice(0, 60)).join(", ");
  const text = [
    ...(ignored.length ? [`Ignored unknown arguments: ${names}. This tool accepts: ${known.join(", ") || "no arguments"}.`] : []),
    ...(notUsed.length ? [`Ignored arguments: ${notUsed.join(", ")}. Only the npm (stdio) server uses them, when it creates a missing knowledge base.`] : []),
  ].join(" ");
  return { ...result, content: [...result.content, { type: "text", text }] };
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

/** The first unknown argument that looks like a misspelt real one, with that real one. */
function misspeltArgument(args: unknown, known: string[]): { given: string; meant: string } | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  const fold = (name: string) => name.toLowerCase().replace(/[_-]/g, "");
  for (const given of Object.keys(args)) {
    if (known.includes(given) || given.length < 4) continue;
    const meant = known.find((name) => name.length >= 4 && (fold(name) === fold(given) || withinOneEdit(name.toLowerCase(), given.toLowerCase())));
    if (meant) return { given, meant };
  }
  return undefined;
}

const UNUSED_HERE: Record<string, string[]> = { crystal_import_knowledge: ["description", "sourceType", "sourceRole", "agentIds"] };

/** The paths of keys that the schema dropped, such as `chunks[0].tags`. */
function droppedKeys(given: unknown, kept: unknown, path = ""): string[] {
  if (!given || !kept || typeof given !== "object" || typeof kept !== "object") return [];
  if (Array.isArray(given)) return given.flatMap((item, index) => droppedKeys(item, (kept as unknown[])[index], `${path}[${index}]`));
  return Object.entries(given).flatMap(([key, value]) => {
    const name = path ? `${path}.${key}` : key;
    return Object.hasOwn(kept, key) ? droppedKeys(value, (kept as Record<string, unknown>)[key], name) : [name];
  });
}

export function createServer(req: Request, toolMode: ToolMode = resolveToolMode()): McpServer {
  const apiKey = getApiKeyFromRequest(req);

  const server = new McpServer(
    {
      name: "memory-crystal-streamable-http",
      version: "0.11.0",
    },
    {
      capabilities: {
        tools: {},
      },
      instructions: SERVER_INSTRUCTIONS[toolMode],
    }
  );

  // Every registration is kept by name: the call handler below looks tools up here, and hybrid hides some.
  const registered = new Map<string, RegisteredTool>();
  const register = server.registerTool.bind(server) as (...args: unknown[]) => RegisteredTool;
  server.registerTool = ((...args: unknown[]) => {
    const tool = register(...args);
    registered.set(args[0] as string, tool);
    return tool;
  }) as typeof server.registerTool;

  // 1. crystal_recall — Semantic search over memories
  server.registerTool(
    "crystal_recall",
    {
      title: MCP_TOOLS.crystal_recall.title,
      description: MCP_TOOLS.crystal_recall.description,
      inputSchema: MCP_TOOLS.crystal_recall.input,
    },
    async ({
      query, mode, stores, categories, tags, limit, channel, sessionKey,
      agentId, agentPool, projectId, repoSlug, scopeToSession, messageLimit, turnId, excludeRecentMessagesMs,
    }) => {
      const raw = recallResponse(await callMemoryCrystalApi({
        path: "/api/mcp/recall",
        apiKey,
        body: {
          query, mode, stores, categories, tags, limit: limit ?? DEFAULT_RECALL_LIMIT,
          channel, sessionKey, agentId: resolveAgentId(agentId, channel), projectId,
          agentPool: agentPool ?? "layer",
          repoSlug, scopeToSession, messageLimit, turnId, excludeRecentMessagesMs,
        },
      }));
      return toTextResult(trimRecallResponse(raw));
    }
  );

  // 2. crystal_remember — Save a memory
  server.registerTool(
    "crystal_remember",
    {
      title: MCP_TOOLS.crystal_remember.title,
      description: MCP_TOOLS.crystal_remember.description,
      inputSchema: MCP_TOOLS.crystal_remember.input,
    },
    async ({ title, content, store, category, tags, confidence, valence, arousal, channel, agentId, projectId, repoSlug }) => {
      const result = await callMemoryCrystalApi({
        path: "/api/mcp/capture",
        apiKey,
        body: { title, content, store, category, tags, confidence, valence, arousal, channel, agentId, projectId, repoSlug },
      });
      return toTextResult(trimRememberResponse(result));
    }
  );

  // 3. crystal_update — Update a memory in place
  server.registerTool(
    "crystal_update",
    {
      title: MCP_TOOLS.crystal_update.title,
      description: MCP_TOOLS.crystal_update.description,
      inputSchema: MCP_TOOLS.crystal_update.input,
    },
    async (args) => {
      // ILL-319: forward the same scope and resolved agentId as crystal_recall.
      // ILL-360: allowRedactedContent is forwarded only when true.
      const result = await callMemoryCrystalApi({
        path: "/api/mcp/update",
        apiKey,
        body: { ...buildWriteRequestBody(args), agentId: resolveAgentId(args.agentId, args.scopeChannel ?? args.channel) },
      });
      return toTextResult(trimWriteResponse(result));
    }
  );

  // Registered under the correct spelling only. A "crystal_supercede" alias used
  // to be advertised alongside it, which burned a second tool slot for a
  // misspelling; POST /api/mcp/supercede still exists server-side so any client
  // pinned to the old wire path keeps working.
  {
    server.registerTool(
      "crystal_supersede",
      {
      title: MCP_TOOLS.crystal_supersede.title,
      description: MCP_TOOLS.crystal_supersede.description,
      inputSchema: MCP_TOOLS.crystal_supersede.input,
    },
      async (args) => {
        // ILL-319: forward the same scope and resolved agentId as crystal_recall.
        // ILL-360: allowRedactedContent is forwarded only when true.
        const result = await callMemoryCrystalApi({
          path: "/api/mcp/supersede",
          apiKey,
          body: { ...buildWriteRequestBody(args), agentId: resolveAgentId(args.agentId, args.scopeChannel ?? args.channel) },
        });
        return toTextResult(trimWriteResponse(result));
      }
    );
  }

  // 4. crystal_recent — Get recent messages
  server.registerTool(
    "crystal_recent",
    {
      title: MCP_TOOLS.crystal_recent.title,
      description: MCP_TOOLS.crystal_recent.description,
      inputSchema: MCP_TOOLS.crystal_recent.input,
    },
    async ({ limit, channel, sessionKey, sinceMs, fromMs, toMs, startDate, endDate, order }) => {
      const raw = requireLists(await callMemoryCrystalApi<any>({
        path: "/api/mcp/recent-messages",
        apiKey,
        body: { limit, channel, sessionKey, sinceMs, fromMs, toMs, startDate, endDate, order },
      }), "message", "messages");
      return toTextResult({
        messages: (raw.messages ?? []).map((m: any) => trimMessage(m, 300)),
        ...channelHintOf(raw),
      });
    }
  );

  // 5. crystal_search_messages — Search conversation logs
  server.registerTool(
    "crystal_search_messages",
    {
      title: MCP_TOOLS.crystal_search_messages.title,
      description: MCP_TOOLS.crystal_search_messages.description,
      inputSchema: MCP_TOOLS.crystal_search_messages.input,
    },
    async ({ query, limit, channel, sessionKey, sinceMs, fromMs, toMs, startDate, endDate, offset }) => {
      const raw = requireLists(await callMemoryCrystalApi<any>({
        path: "/api/mcp/search-messages",
        apiKey,
        body: { query, limit, channel, sessionKey, sinceMs, fromMs, toMs, startDate, endDate, offset },
      }), "message", "messages");
      return toTextResult({
        messages: (raw.messages ?? []).map((m: any) => trimRecallMessage(m, 300, query)),
        // Without it a caller cannot tell a full answer from the first page.
        ...(raw.pagination ? { pagination: raw.pagination } : {}),
        ...channelHintOf(raw),
      });
    }
  );

  // 6. crystal_what_do_i_know — Topic summary (recall-based)
  server.registerTool(
    "crystal_what_do_i_know",
    {
      title: MCP_TOOLS.crystal_what_do_i_know.title,
      description: MCP_TOOLS.crystal_what_do_i_know.description,
      inputSchema: MCP_TOOLS.crystal_what_do_i_know.input,
    },
    async ({ topic, limit, stores, tags, channel, sessionKey, agentId, projectId, repoSlug }) => {
      const raw = recallResponse(await callMemoryCrystalApi({
        path: "/api/mcp/recall",
        apiKey,
        body: { query: topic, limit, stores, tags, channel, sessionKey, agentId: resolveAgentId(agentId, channel), projectId, repoSlug },
      }));
      return toTextResult(trimRecallResponse(raw, 500));
    }
  );

  // 7. crystal_why_did_we — Decision archaeology (recall-based)
  server.registerTool(
    "crystal_why_did_we",
    {
      title: MCP_TOOLS.crystal_why_did_we.title,
      description: MCP_TOOLS.crystal_why_did_we.description,
      inputSchema: MCP_TOOLS.crystal_why_did_we.input,
    },
    async ({ decision, limit, channel, sessionKey, agentId, projectId, repoSlug }) => {
      const raw = recallResponse(await callMemoryCrystalApi({
        path: "/api/mcp/recall",
        apiKey,
        body: {
          query: decision,
          categories: ["decision"],
          limit: limit ?? 8,
          mode: "decision",
          channel,
          sessionKey,
          agentId: resolveAgentId(agentId, channel),
          projectId,
          repoSlug,
        },
      }));
      const memories = Array.isArray((raw as any)?.memories) ? (raw as any).memories : [];
      if (memories.length > 0) {
        return toTextResult(trimRecallResponse(raw, 500));
      }
      const fallback = recallResponse(await callMemoryCrystalApi({
        path: "/api/mcp/recall",
        apiKey,
        body: {
          query: decision,
          limit: Math.min(limit ?? 8, 5),
          mode: "general",
          channel,
          sessionKey,
          agentId: resolveAgentId(agentId, channel),
          projectId,
          repoSlug,
        },
      }));
      const fallbackMemories = trimRecallResponse(fallback, 500).memories ?? [];
      return toTextResult({
        decision,
        reasoning: "No decision memories matched; related non-decision context is returned separately.",
        relatedMemories: [],
        // The declaration promises at most 5; execute enforces it, and classic output is unchanged.
        fallbackMemories: inHostCall() ? fallbackMemories.slice(0, 5) : fallbackMemories,
      });
    }
  );

  // 8. crystal_forget — Archive a memory
  server.registerTool(
    "crystal_forget",
    {
      title: MCP_TOOLS.crystal_forget.title,
      description: MCP_TOOLS.crystal_forget.description,
      inputSchema: MCP_TOOLS.crystal_forget.input,
      annotations: MCP_TOOLS.crystal_forget.annotations,
    },
    async ({ memoryId, permanent, reason, channel, agentId, projectId, repoSlug }) => {
      // ILL-319: same resolved agentId as crystal_recall for the by-id gate.
      const result = await callMemoryCrystalApi({
        path: "/api/mcp/forget",
        apiKey,
        body: { memoryId, permanent, reason, channel, agentId: resolveAgentId(agentId, channel), projectId, repoSlug },
      });
      return toTextResult(result);
    }
  );

  // 12. crystal_stats — Get stats
  server.registerTool(
    "crystal_stats",
    {
      title: MCP_TOOLS.crystal_stats.title,
      description: MCP_TOOLS.crystal_stats.description,
      inputSchema: MCP_TOOLS.crystal_stats.input,
    },
    async ({ channel }) => {
      const result = await callMemoryCrystalApi({
        method: "GET",
        path: withQuery("/api/mcp/stats", { channel }),
        apiKey,
      });
      return toTextResult(result);
    }
  );

  // 13. crystal_checkpoint — Create checkpoint
  server.registerTool(
    "crystal_checkpoint",
    {
      title: MCP_TOOLS.crystal_checkpoint.title,
      description: MCP_TOOLS.crystal_checkpoint.description,
      inputSchema: MCP_TOOLS.crystal_checkpoint.input,
    },
    async ({ mode, label, description, memoryIds, sessionId, sessionKey, semanticSummary, tags, limit, createdBy, channel, agentId }) => {
      const result = await callMemoryCrystalApi({
        path: "/api/mcp/checkpoint",
        apiKey,
        body: { mode, label, description, channel, agentId, sessionKey, memoryIds, sessionId, semanticSummary, tags, limit, createdBy },
      });
      return toTextResult(result);
    }
  );

  // 14. crystal_wake — Get wake briefing
  server.registerTool(
    "crystal_wake",
    {
      title: MCP_TOOLS.crystal_wake.title,
      description: MCP_TOOLS.crystal_wake.description,
      inputSchema: MCP_TOOLS.crystal_wake.input,
    },
    async ({ channel, agentId }) => {
      const raw = requireLists(await callMemoryCrystalApi<any>({
        path: "/api/mcp/wake",
        apiKey,
        body: { channel, agentId: resolveAgentId(agentId, channel), ...(toolMode === "classic" && resolveToolMode() === "classic" ? {} : { toolMode }) },
      }), "wake", "recentMemories", "recentMessages");
      return toTextResult({
        briefing: redactSecrets(raw.briefing),
        lastCheckpoint: raw.lastCheckpoint
          ? { label: redactSecrets(String(raw.lastCheckpoint.label ?? "")), createdAt: raw.lastCheckpoint.createdAt }
          : null,
        recentMemories: (raw.recentMemories ?? []).slice(0, 5).map((m: any) => trimMemory(m, 200)),
        recentMessages: (raw.recentMessages ?? []).slice(0, 5).map((m: any) => trimMessage(m, 150)),
      });
    }
  );

  // 15. crystal_preflight — Pre-flight check (recall-based)
  server.registerTool(
    "crystal_preflight",
    {
      title: MCP_TOOLS.crystal_preflight.title,
      description: MCP_TOOLS.crystal_preflight.description,
      inputSchema: MCP_TOOLS.crystal_preflight.input,
    },
    async ({ action, limit, channel, sessionKey, agentId, projectId, repoSlug }) => {
      const raw = recallResponse(await callMemoryCrystalApi({
        path: "/api/mcp/recall",
        apiKey,
        body: buildPreflightRecallRequest({
          action,
          limit,
          channel,
          sessionKey,
          agentId: resolveAgentId(agentId, channel),
          projectId,
          repoSlug,
        }),
      }));
      return toTextResult(trimRecallResponse(raw, 400));
    }
  );

  // 16. crystal_trace — Trace memory back to source conversation
  server.registerTool(
    "crystal_trace",
    {
      title: MCP_TOOLS.crystal_trace.title,
      description: MCP_TOOLS.crystal_trace.description,
      inputSchema: MCP_TOOLS.crystal_trace.input,
    },
    async ({ memoryId, channel, agentId, projectId, repoSlug }) => {
      try {
        // ILL-319: same resolved agentId as crystal_recall for the by-id gate.
        const result = await callMemoryCrystalApi({
          path: "/api/mcp/trace",
          apiKey,
          body: { memoryId, channel, agentId: resolveAgentId(agentId, channel), projectId, repoSlug },
        });
        return toTextResult(result);
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  // 16b. crystal_get_memory — Fetch complete memory text after a truncated recall result
  server.registerTool(
    "crystal_get_memory",
    {
      title: MCP_TOOLS.crystal_get_memory.title,
      description: MCP_TOOLS.crystal_get_memory.description,
      inputSchema: MCP_TOOLS.crystal_get_memory.input,
    },
    async ({ memoryId, channel, agentId, projectId, repoSlug }) => {
      try {
        const result = await callMemoryCrystalApi({
          path: "/api/mcp/memory",
          apiKey,
          body: {
            memoryId: memoryId.trim(),
            channel,
            agentId: resolveAgentId(agentId, channel),
            projectId,
            repoSlug,
          },
        });
        return toTextResult(result);
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : String(error));
      }
    }
  );

  // 17. crystal_create_knowledge_base — Create KB
  server.registerTool(
    "crystal_create_knowledge_base",
    {
      title: MCP_TOOLS.crystal_create_knowledge_base.title,
      description: MCP_TOOLS.crystal_create_knowledge_base.description,
      inputSchema: MCP_TOOLS.crystal_create_knowledge_base.input,
    },
    async ({ name, description, scope, sourceType, sourceRole, agentId, agentIds, channel, peerScopePolicy }) => {
      const result = await callMemoryCrystalApi({
        path: "/api/knowledge-bases",
        apiKey,
        body: {
          name,
          description,
          scope: scope ?? channel,
          sourceType,
          sourceRole,
          agentIds: agentIds ?? (agentId ? [agentId] : undefined),
          channel,
          peerScopePolicy,
        },
      });
      return toTextResult(result);
    }
  );

  // 18. crystal_list_knowledge_bases — List KBs
  server.registerTool(
    "crystal_list_knowledge_bases",
    {
      title: MCP_TOOLS.crystal_list_knowledge_bases.title,
      description: MCP_TOOLS.crystal_list_knowledge_bases.description,
      inputSchema: MCP_TOOLS.crystal_list_knowledge_bases.input,
    },
    async ({ includeInactive, scope, agentId, channel }) => {
      const result = await callMemoryCrystalApi({
        method: "GET",
        path: withQuery("/api/knowledge-bases", { includeInactive, scope: scope ?? channel, agentId }),
        apiKey,
      });
      return toTextResult(trimKnowledgeResponse(result));
    }
  );

  // The name lookup lists with the same scope and agent the stdio server sends for the same tool, so a name that is
  // unique for one agent resolves the same way on both servers.
  async function resolveKnowledgeBaseId(id?: string, name?: string, visibleTo: { scope?: string; agentId?: string } = {}): Promise<string> {
    if (id) return id;
    if (!name?.trim()) throw new Error("knowledgeBaseId or knowledgeBaseName is required");
    const result = requireLists(await callMemoryCrystalApi<{ knowledgeBases?: Array<{ _id: string; name: string; scope?: string; isActive?: boolean }> }>({
      method: "GET", path: withQuery("/api/knowledge-bases", { includeInactive: true, scope: visibleTo.scope, agentId: visibleTo.agentId, name: name.trim() }), apiKey,
    }), "knowledge base", "knowledgeBases");
    const match = pickKnowledgeBaseByName(result.knowledgeBases ?? [], name);
    if (!match) throw new Error("Knowledge base not found");
    return match._id;
  }

  server.registerTool("crystal_list_knowledge_base_memories", {
      title: MCP_TOOLS.crystal_list_knowledge_base_memories.title,
      description: MCP_TOOLS.crystal_list_knowledge_base_memories.description,
      inputSchema: MCP_TOOLS.crystal_list_knowledge_base_memories.input,
    }, async ({ knowledgeBaseId, knowledgeBaseName, limit, cursor }) => {
      try {
        const id = await resolveKnowledgeBaseId(knowledgeBaseId, knowledgeBaseName);
        return toTextResult(await callMemoryCrystalApi({ method: "GET", apiKey,
          path: withQuery(`/api/knowledge-bases/${encodeURIComponent(id)}/memories`, { limit, cursor }) }));
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : "Failed to list knowledge base memories");
      }
  });

  server.registerTool("crystal_empty_knowledge_base", {
      title: MCP_TOOLS.crystal_empty_knowledge_base.title,
      description: MCP_TOOLS.crystal_empty_knowledge_base.description,
      inputSchema: MCP_TOOLS.crystal_empty_knowledge_base.input,
      annotations: MCP_TOOLS.crystal_empty_knowledge_base.annotations,
    }, async ({ knowledgeBaseId, knowledgeBaseName }) => {
      try {
        const id = await resolveKnowledgeBaseId(knowledgeBaseId, knowledgeBaseName);
        return toTextResult(await callMemoryCrystalApi({ apiKey, path: `/api/knowledge-bases/${encodeURIComponent(id)}/empty` }));
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : "Failed to empty knowledge base");
      }
  });

  server.registerTool("crystal_delete_knowledge_base", {
      title: MCP_TOOLS.crystal_delete_knowledge_base.title,
      description: MCP_TOOLS.crystal_delete_knowledge_base.description,
      inputSchema: MCP_TOOLS.crystal_delete_knowledge_base.input,
      annotations: MCP_TOOLS.crystal_delete_knowledge_base.annotations,
    }, async ({ knowledgeBaseId, knowledgeBaseName }) => {
      try {
        const id = await resolveKnowledgeBaseId(knowledgeBaseId, knowledgeBaseName);
        return toTextResult(await callMemoryCrystalApi({ method: "DELETE", apiKey, path: `/api/knowledge-bases/${encodeURIComponent(id)}` }));
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : "Failed to delete knowledge base");
      }
  });

  // 19. crystal_set_knowledge_base_access — Manage KB agent allowlist
  server.registerTool(
    "crystal_set_knowledge_base_access",
    {
      title: MCP_TOOLS.crystal_set_knowledge_base_access.title,
      description: MCP_TOOLS.crystal_set_knowledge_base_access.description,
      inputSchema: MCP_TOOLS.crystal_set_knowledge_base_access.input,
    },
    async ({ knowledgeBaseId, knowledgeBaseName, action, agentId, agentIds, channel }) => {
      if (!knowledgeBaseId && !knowledgeBaseName) {
        throw new Error("knowledgeBaseId or knowledgeBaseName is required");
      }
      if (action === "set" && !Array.isArray(agentIds)) {
        throw new Error("agentIds is required when action is set");
      }

      const listed = await callMemoryCrystalApi<{ knowledgeBases?: any[] }>({
        method: "GET",
        path: withQuery("/api/knowledge-bases", { includeInactive: true, name: knowledgeBaseId ? undefined : knowledgeBaseName!.trim() }),
        apiKey,
      });
      const bases = Array.isArray(listed?.knowledgeBases) ? listed.knowledgeBases : [];
      const knowledgeBase = knowledgeBaseId
        ? bases.find((kb) => String(kb?._id || "") === knowledgeBaseId)
        : pickKnowledgeBaseByName(bases, knowledgeBaseName!);
      if (!knowledgeBase) throw new Error(`Knowledge base not found${knowledgeBaseName ? `: ${knowledgeBaseName}` : ""}`);

      let nextAgentIds: string[] | null;
      if (action === "open") {
        nextAgentIds = null;
      } else if (action === "set") {
        nextAgentIds = normalizeKnowledgeBaseAgentIds(agentIds);
      } else {
        const targetAgentId = resolveAgentId(agentId, channel);
        if (!targetAgentId) throw new Error("agentId is required because the current agent identity is unavailable");
        const currentAgentIds = normalizeKnowledgeBaseAgentIds(knowledgeBase.agentIds);
        nextAgentIds = action === "add"
          ? normalizeKnowledgeBaseAgentIds([...currentAgentIds, targetAgentId])
          : currentAgentIds.filter((value) => value !== targetAgentId);
      }

      const result = await callMemoryCrystalApi({
        method: "PATCH",
        path: `/api/knowledge-bases/${knowledgeBase._id}`,
        apiKey,
        body: { agentIds: nextAgentIds },
      });
      return toTextResult({ name: knowledgeBase.name, ...(result as object) });
    }
  );

  // 20. crystal_query_knowledge_base — Query KB
  server.registerTool(
    "crystal_query_knowledge_base",
    {
      title: MCP_TOOLS.crystal_query_knowledge_base.title,
      description: MCP_TOOLS.crystal_query_knowledge_base.description,
      inputSchema: MCP_TOOLS.crystal_query_knowledge_base.input,
    },
    async ({ knowledgeBaseId, knowledgeBaseName, query, limit, agentId, channel }) => {
      if (!knowledgeBaseId && !knowledgeBaseName) {
        return toolErrorResult("knowledgeBaseId or knowledgeBaseName is required");
      }
      try {
        const id = await resolveKnowledgeBaseId(knowledgeBaseId, knowledgeBaseName, { scope: channel, agentId: resolveAgentId(agentId, channel) });
        const result = await callMemoryCrystalApi({
          path: `/api/knowledge-bases/${encodeURIComponent(id)}/query`,
          apiKey,
          body: { query, limit, agentId: resolveAgentId(agentId, channel), channel },
        });
        return toTextResult(trimKnowledgeResponse(result));
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : "Failed to query knowledge base");
      }
    }
  );

  // 21. crystal_import_knowledge — Import KB chunks
  server.registerTool(
    "crystal_import_knowledge",
    {
      title: MCP_TOOLS.crystal_import_knowledge.title,
      description: MCP_TOOLS.crystal_import_knowledge.description,
      inputSchema: MCP_TOOLS.crystal_import_knowledge.input,
    },
    async ({ knowledgeBaseId, knowledgeBaseName, chunks, scope }) => {
      try {
        const id = await resolveKnowledgeBaseId(knowledgeBaseId, knowledgeBaseName, { scope });
        const result = await callMemoryCrystalApi({
          path: `/api/knowledge-bases/${encodeURIComponent(id)}/import`,
          apiKey,
          body: { chunks },
        });
        return toTextResult(result);
      } catch (error) {
        return toolErrorResult(error instanceof Error ? error.message : "Failed to import knowledge");
      }
    }
  );

  // crystal_health — Authenticated liveness, not an inference/readiness probe.
  server.registerTool(
    "crystal_health",
    {
      title: MCP_TOOLS.crystal_health.title,
      description: MCP_TOOLS.crystal_health.description,
      inputSchema: MCP_TOOLS.crystal_health.input,
    },
    async ({ limit }) => {
      const raw = await callMemoryCrystalApi({
        path: "/api/mcp/health",
        apiKey,
        body: { limit },
      });
      const result = mergeHealthServerBuild(raw);
      return toTextResult(result);
    }
  );

  const hybrid = toolMode === "hybrid" ? registerHybridTools(server, registered, apiKey, oauthSubjects.get(req)) : undefined;
  const listed = toolMode === "hybrid"
    ? [...HYBRID_CLASSIC_TOOLS.map((name) => ({ ...MCP_TOOLS[name], description: hybridDescription(name) })), HYBRID_TOOLS.search, HYBRID_TOOLS.execute]
    : Object.values(MCP_TOOLS);

  server.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: listed.map((tool) => ({
      name: tool.name,
      title: tool.title,
      description: tool.description,
      inputSchema: toolInputSchema(tool.input),
      execution: { taskSupport: "forbidden" as const },
      ...(tool.annotations ? { annotations: tool.annotations } : {}),
    })),
  }));

  server.server.setRequestHandler(z.object({ method: z.literal(INVALID_CALL), params: z.object({ message: z.string() }) }), (request) => {
    throw Object.assign(new Error(request.params.message), { code: ErrorCode.InvalidParams });
  });

  // Not the SDK's handler: it answers wrong arguments with raw validator JSON, and drops unknown ones in silence.
  const inputs = new Map(listed.map((tool) => [tool.name, z.object(tool.input)]));
  server.server.setRequestHandler(CallToolRequestSchema, async (request, extra): Promise<CallToolResult> => {
    const { name, arguments: args = {} } = request.params;
    const tool = registered.get(name);
    const input = inputs.get(name);
    // The protocol's own error, as its specification asks. Wrong arguments are a tool error, which the model reads and corrects.
    if (!tool || !input) {
      throw Object.assign(new Error(`Tool ${name.slice(0, 100)} not found${hybrid?.hiddenToolHint(name) ?? ""}`), { code: ErrorCode.InvalidParams });
    }
    try {
      const misspelt = misspeltArgument(args, Object.keys(input.shape));
      if (misspelt) return toolErrorResult(`Unknown argument "${misspelt.given.slice(0, 60)}". Did you mean "${misspelt.meant}"?`);
      const parsed = input.safeParse(args);
      if (!parsed.success) return toolErrorResult(`Input validation error: Invalid arguments for tool ${name}: ${describeIssues(parsed.error)}`);
      const run = tool.handler as (args: unknown, extra: unknown) => CallToolResult | Promise<CallToolResult>;
      return withIgnoredArguments(await run(parsed.data, extra), args, parsed.data, Object.keys(input.shape), UNUSED_HERE[name]);
    } catch (error) {
      return toolErrorResult(error instanceof Error ? error.message : String(error));
    }
  });

  // The SDK announces tools.listChanged as soon as a tool is registered. Here each request gets its own server and /mcp has
  // no stream to send that notification on, so the tool list cannot change while a client uses it: do not promise it.
  // The SDK types getCapabilities as private; it is what the initialize answer reads, and capabilities cannot be removed.
  const lowLevel = server.server as unknown as { getCapabilities(): ServerCapabilities };
  const capabilities = lowLevel.getCapabilities.bind(lowLevel);
  lowLevel.getCapabilities = () => {
    const { tools, ...rest } = capabilities();
    if (!tools) return rest;
    const { listChanged: _neverSent, ...toolCapabilities } = tools;
    return { ...rest, tools: toolCapabilities };
  };

  return server;
}

/**
 * Hybrid mode: remove every classic tool but crystal_recall and crystal_remember, so a hidden
 * name is an unknown tool, and add search and execute. execute first verifies the caller's API key
 * with the authenticated health route, unless a private server's gateway in front already did (MCP_CALLER_VERIFIED=1), then calls the removed handlers with that key after the
 * shared runner checks the method and its arguments. Each offered handler's structuredContent is
 * the shape its catalogue declaration names (whyDidWe: WhyDidWeResult, both branches). Without such a gateway the
 * server is shared by many accounts, so execute keeps ACCOUNT_LIMITS per key.
 */
function registerHybridTools(server: McpServer, registered: Map<string, RegisteredTool>, apiKey: string | undefined, oauthSubject?: string) {
  const handlers = new Map([...registered].map(([name, tool]) => [name, tool.handler as (args: unknown, extra: unknown) => unknown]));
  for (const [name, tool] of registered) {
    if (HYBRID_CLASSIC_TOOLS.includes(name)) continue;
    tool.remove();
    registered.delete(name);
  }
  const privateServer = process.env.MCP_CALLER_VERIFIED === "1";
  const hybrid = createHybridTools({
    catalogue: CODE_MODE_CATALOGUE,
    redact: redactSecrets,
    account: privateServer ? undefined : createHash("sha256").update(oauthSubject ?? apiKey ?? "").digest("hex"),
    howToSwitch: `set ${TOOL_MODE_PARAM}=classic in this server's URL`,
    admit: privateServer ? undefined : async (signal) => {
      await callMemoryCrystalApi({ path: MCP_TOOLS.crystal_health.route.path, apiKey, body: {}, signal });
    },
    invoke: async (tool, args) => {
      const handler = handlers.get(tool);
      if (!handler) throw new Error("not available on this server");
      return structuredToolResult((await handler(args, {})) as CallToolResult);
    },
  });
  const { search, execute } = HYBRID_TOOLS;
  server.registerTool(
    search.name,
    { title: search.title, description: search.description, inputSchema: search.input, annotations: search.annotations },
    async (args) => hybrid.search(args),
  );
  server.registerTool(
    execute.name,
    { title: execute.title, description: execute.description, inputSchema: execute.input, annotations: execute.annotations },
    async (args, extra) => hybrid.execute(args, extra.signal),
  );
  return hybrid;
}

/**
 * Normalize a JSON-RPC tools/call request that omits the "arguments" member or sends null.
 * Tools without required arguments accept `{}` when arguments is missing.
 * JSON-RPC batch requests (arrays) are handled element-by-element.
 */
function normalizeMissingArguments(body: unknown): unknown {
  // One level only: a batch holds messages, never batches.
  return Array.isArray(body) ? body.map(withArguments) : withArguments(body);
}

function withArguments(body: unknown): unknown {
  if (!body || typeof body !== "object") return body;
  const obj = body as Record<string, unknown>;
  if (obj.method !== "tools/call") return obj;
  if (!("params" in obj) || typeof obj.params !== "object" || obj.params === null) return obj;
  const params = obj.params as Record<string, unknown>;
  if (params.arguments !== undefined && params.arguments !== null) return obj;
  return { ...obj, params: { ...params, arguments: {} } };
}

const INVALID_CALL = "memorycrystal/invalid-call";

/** A tools/call that the SDK would refuse with raw validator JSON and the code for a server fault. */
function malformedCall(item: any): string | null {
  if (!item || typeof item !== "object" || item.method !== "tools/call" || item.id === undefined) return null;
  const params = item.params;
  if (!params || typeof params !== "object" || typeof params.name !== "string" || !params.name) {
    return "Invalid params: params.name must be the name of a tool.";
  }
  if (typeof params.arguments !== "object" || Array.isArray(params.arguments)) {
    return "Invalid params: params.arguments must be an object.";
  }
  return null;
}

function answerMalformedInBatch(body: unknown[]): unknown[] {
  return body.map((item: any) => {
    const message = malformedCall(item);
    return message === null ? item : { jsonrpc: "2.0", id: item.id, method: INVALID_CALL, params: { message } };
  });
}

/** The media type of a header such as Content-Type or one entry of Accept, lower case and without parameters. */
function mediaType(value: unknown): string {
  return String(value ?? "").split(";", 1)[0].trim().toLowerCase();
}

const requestsWithBody = new WeakSet<object>();

async function handleMcpRequest(req: Request, res: express.Response) {
  // Only JSON is read. Anything else would reach the SDK without a body and fail there as a server fault.
  if (mediaType(req.headers["content-type"]) !== "application/json") {
    res.status(415).json({ jsonrpc: "2.0", error: { code: -32000, message: "Unsupported Media Type: send Content-Type: application/json." }, id: null });
    return;
  }
  if (!requestsWithBody.has(req)) {
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: "The request body is empty: send a JSON-RPC message." }, id: null });
    return;
  }
  if (Array.isArray(req.body) && req.body.length === 0) {
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: "The batch is empty." }, id: null });
    return;
  }
  // The SDK reports these as a parse error, although the JSON is fine.
  if (req.method === "POST") {
    const messages = Array.isArray(req.body) ? req.body : [req.body];
    const wrong = messages.find((item) => item?.jsonrpc !== "2.0");
    if (wrong !== undefined) {
      const id = typeof wrong?.id === "string" || typeof wrong?.id === "number" ? wrong.id : null;
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: 'Invalid request: every message needs "jsonrpc": "2.0".' }, id });
      return;
    }
    const shapeless = messages.find((item) => typeof item.method !== "string" && !("result" in item) && !("error" in item));
    if (shapeless !== undefined) {
      const id = typeof shapeless.id === "string" || typeof shapeless.id === "number" ? shapeless.id : null;
      res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: 'Invalid request: "method" is missing.' }, id });
      return;
    }
  }
  const normalized = normalizeMissingArguments(req.body);
  const malformed = Array.isArray(normalized) ? null : malformedCall(normalized);
  if (malformed !== null) {
    res.json({ jsonrpc: "2.0", error: { code: ErrorCode.InvalidParams, message: malformed }, id: (normalized as { id?: unknown }).id });
    return;
  }
  const body = Array.isArray(normalized) ? answerMalformedInBatch(normalized) : normalized;
  const toolMode = res.locals.toolMode as ToolMode;
  const server = createServer(req, toolMode);
  const transport = new StreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });

  try {
    // Hybrid: a client that disconnects first closes the transport, which aborts execute.
    if (toolMode === "hybrid") {
      res.on("close", () => {
        if (!res.writableFinished) void transport.close().catch(() => undefined);
      });
    }
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  } catch (error) {
    const frames = error instanceof Error ? (error.stack ?? "").split("\n").filter((line) => /^\s+at /.test(line)).slice(0, 5).join("\n") : "";
    console.error(`[mcp] request failed in the transport: type=${error instanceof Error ? error.name : typeof error}${frames ? `\n${frames}` : ""}`);
    if (!res.headersSent) {
      res.status(500).json({
        jsonrpc: "2.0",
        error: {
          code: -32603,
          message: "Internal server error",
        },
        id: null,
      });
    }
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

const host = process.env.HOST || "0.0.0.0";
const port = Number.parseInt(process.env.PORT || String(DEFAULT_PORT), 10);
const allowedHosts = [
  ...(process.env.MCP_ALLOWED_HOSTS || "").split(",").map((value) => value.trim()).filter(Boolean),
  process.env.RAILWAY_PUBLIC_DOMAIN,
  process.env.RAILWAY_PRIVATE_DOMAIN,
  "healthcheck.railway.app",
  "localhost",
  "127.0.0.1",
  "[::1]",
].filter((value): value is string => Boolean(value));
// Not the SDK's createMcpExpressApp: its own JSON parser runs first and refuses bodies over 100 KB.
const app = express();
app.use(hostHeaderValidation([...new Set(allowedHosts)]));
const OAUTH_ISSUER = oauthIssuer();
const oauthSubjects = new WeakMap<object, string>();
if (OAUTH_ISSUER) mountOAuth(app, OAUTH_ISSUER, getApiBaseUrl);
app.use(express.json({ limit: "1mb", verify: (req, _res, buf) => { if (buf.length > 0) requestsWithBody.add(req); } }));

/** The method name for the log. Any other text is a caller's own words, which could hold a secret or fake a log line. */
function loggedMethod(method: unknown): string {
  if (method === undefined) return "-";
  const known = /^(?:initialize|ping|(?:tools|resources|prompts|roots|resources\/templates)\/list|tools\/call|resources\/(?:read|subscribe|unsubscribe)|prompts\/get|completion\/complete|logging\/setLevel|notifications\/[a-z_]{1,20}(?:\/[a-z_]{1,20})?)$/;
  return typeof method === "string" && known.test(method) ? method : "(unknown method)";
}

const TOOL_MODE_PARAM = "tool_mode";

/** The tool mode a request names in its URL (?tool_mode=hybrid), else the server's own. Any other value throws. */
function requestToolMode(req: Request): ToolMode {
  const asked = new URL(req.originalUrl, "http://localhost").searchParams.getAll(TOOL_MODE_PARAM);
  if (asked.length === 0) return resolveToolMode();
  const mode = asked.length === 1 ? asked[0].trim().toLowerCase() : "";
  if (mode === "classic" || mode === "hybrid") return mode;
  throw new Error(`${TOOL_MODE_PARAM} in the server URL must be given once, as "hybrid" for the four-tool list or "classic" for every tool. Leave it out for this server's default tool list.`);
}

/** A tools/call's tool name for the log when it is one this server knows. Any other text is the caller's own. */
function loggedTool(message: unknown): string {
  const name = (message as { params?: { name?: unknown } })?.params?.name;
  const known = typeof name === "string" && (Object.prototype.hasOwnProperty.call(MCP_TOOLS, name) || name === HYBRID_TOOLS.search.name || name === HYBRID_TOOLS.execute.name);
  return known ? name : "(unknown tool)";
}

/** The media types an MCP client may name. Everything else in Accept, quoted parameters included, is the client's own text. */
const LOGGED_ACCEPT_TYPES = ["application/json", "text/event-stream", "application/*", "text/*", "*/*"];

/** The known media types a client accepts, for the log, and "other" when it named anything else. */
function loggedAccept(accept: string): string {
  const named = accept.split(",").map(mediaType).filter(Boolean);
  const known = LOGGED_ACCEPT_TYPES.filter((type) => named.includes(type));
  const other = named.some((type) => !LOGGED_ACCEPT_TYPES.includes(type)) ? ["other"] : [];
  return [...known, ...other].join(",") || "(none)";
}

// MCP client compatibility middleware:
// 1. Patch Accept header — SDK returns 406 unless both application/json and
//    text/event-stream are present. Some clients (e.g. Codex) send narrower values.
// 2. Log request metadata for discovery diagnostics (no secrets or bodies).
app.use("/mcp", async (req, res, next) => {
  const originalAccept = req.headers.accept || "";
  const needs = [];
  if (!originalAccept.includes("application/json")) needs.push("application/json");
  if (!originalAccept.includes("text/event-stream")) needs.push("text/event-stream");
  if (needs.length) {
    req.headers.accept = originalAccept
      ? `${originalAccept}, ${needs.join(", ")}`
      : needs.join(", ");
  }

  // Extract MCP method name from JSON-RPC body (if parsed)
  const first = Array.isArray(req.body) ? req.body[0] : req.body;
  const mcpMethod = loggedMethod(first?.method);
  const hasAuth = Boolean(req.headers.authorization);
  let modeError: string | undefined;
  try {
    res.locals.toolMode = requestToolMode(req);
  } catch (error) {
    modeError = (error as Error).message;
  }
  const tools = (Array.isArray(req.body) ? req.body : [req.body]).filter((message) => message?.method === "tools/call").map(loggedTool);
  const tool = tools.length > 0 ? ` tool=${tools.slice(0, 10).join(",")}${tools.length > 10 ? `,+${tools.length - 10}` : ""}` : "";

  res.on("finish", () => {
    console.log(
      `[mcp] ${req.method} ${mcpMethod} accept=${loggedAccept(originalAccept)} ` +
        `auth=${hasAuth} status=${res.statusCode} content-type=${res.getHeader("content-type") || "-"} mode=${res.locals.toolMode ?? "invalid"}${tool}`
    );
  });

  if (!hasAuth) {
    if (OAUTH_ISSUER) res.set("WWW-Authenticate", challenge(OAUTH_ISSUER, req));
    res.status(401).json({
      jsonrpc: "2.0",
      error: {
        code: -32001,
        message: "Unauthorized. Send Authorization: Bearer <key>.",
      },
      id: req.body?.id ?? null,
    });
    return;
  }
  if (modeError) {
    res.status(400).json({ jsonrpc: "2.0", error: { code: -32600, message: modeError }, id: req.body?.id ?? null });
    return;
  }
  const bearer = getApiKeyFromRequest(req);
  if (OAUTH_ISSUER && bearer?.startsWith(ACCESS_TOKEN_PREFIX)) {
    let check: Awaited<ReturnType<typeof checkAccessToken>>;
    try {
      check = await checkAccessToken(getApiBaseUrl(), OAUTH_ISSUER, bearer);
    } catch {
      res.status(503).json({ jsonrpc: "2.0", error: { code: -32000, message: "Sign-in could not be checked right now. Try again shortly." }, id: req.body?.id ?? null });
      return;
    }
    if (!check.ok) {
      res.set("WWW-Authenticate", challenge(OAUTH_ISSUER, req, "invalid_token"));
      res.status(401).json({ jsonrpc: "2.0", error: { code: -32001, message: "Unauthorized. The sign-in has expired or was disconnected: sign in again." }, id: req.body?.id ?? null });
      return;
    }
    oauthSubjects.set(req, check.subject);
  }

  next();
});

app.get("/health", (_req, res) => {
  res.json({
    ok: true,
    name: "memory-crystal-streamable-http",
    apiUrl: getApiBaseUrl(),
  });
});

app.post("/mcp", handleMcpRequest);
app.get("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed. Use POST for Streamable HTTP MCP requests.",
    },
    id: null,
  });
});
app.delete("/mcp", (_req, res) => {
  res.status(405).set("Allow", "POST").json({
    jsonrpc: "2.0",
    error: {
      code: -32000,
      message: "Method not allowed.",
    },
    id: null,
  });
});

/** True for valid JSON that is not an object, such as null or "x", which Express refuses like broken JSON. */
function isJson(body: unknown): boolean {
  try {
    JSON.parse(String(body));
    return true;
  } catch {
    return false;
  }
}

// A body that cannot be read (bad JSON, over 1 MB) gets a JSON-RPC error. Express would log it with the body.
app.use(((error, _req, res, next) => {
  if (res.headersSent) return next(error);
  const status = Number(error?.status) || 500;
  const [code, message] =
    error?.type === "entity.too.large" ? [-32600, "The request is larger than 1 MB. Split it into smaller requests."]
    : error?.type === "entity.parse.failed" && isJson(error.body) ? [-32600, "The request must be a JSON-RPC message object."]
    : status < 500 ? [-32700, "The request body is not valid JSON."]
    : [-32603, "Internal server error"];
  console.error(`[mcp] request failed: status=${status} type=${error?.type ?? error?.name ?? "unknown"}`);
  res.status(status).json({ jsonrpc: "2.0", error: { code, message }, id: null });
}) as ErrorRequestHandler);

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // An invalid CRYSTAL_TOOL_MODE or CRYSTAL_EXECUTE_TIMEOUT_MS stops startup instead of failing every request.
  resolveToolMode();
  executeTimeLimits();
  app.listen(port, host, (error?: Error) => {
    if (error) {
      console.error(`Memory Crystal MCP server failed to listen on ${host}:${port}: ${error.message}`);
      process.exitCode = 1;
      return;
    }
    console.log(`Memory Crystal MCP server listening on http://${host}:${port}/mcp`);
  });
}
