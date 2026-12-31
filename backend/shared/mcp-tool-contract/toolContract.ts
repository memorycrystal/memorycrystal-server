// Canonical MCP tool contract for both servers.
// Edit this file, then run `node scripts/generate-mcp-tool-contract.mjs`.
// The generator copies it into mcp-server and packages/mcp-server. Each package
// compiles its own copy. Neither package depends on this directory at runtime.
import type { Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";

export const DEFAULT_RECALL_LIMIT = 12;
export const RECALL_MEMORY_CONTENT_MAX = 600;
export const RECALL_MESSAGE_CONTENT_MAX = 200;
export const RECALL_ASSET_CONTENT_MAX = 300;

const SECRET_KEY_NAME = String.raw`(?!(?:[A-Za-z0-9_-]{0,64}token[A-Za-z0-9_-]{0,64}count[A-Za-z0-9_-]{0,64})\b)(?:[A-Za-z0-9_-]{0,64}(?:api[_-]?key|apiKey|token|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|id[_-]?token|idToken|auth[_-]?token|authToken|secret|client[_-]?secret|clientSecret|password|passwd|private[_-]?key|privateKey)[A-Za-z0-9_-]{0,64})`;

// A credential written as a sentence: "the wifi password is ...", "the login for the router is now ...". The value must look
// like a secret: 6 or more characters without a space, with a digit or a symbol, and not a number with a unit, a date, a
// path, an address or a host name.
const SECRET_IN_PROSE = String.raw`\b((?:pass(?:word|code|phrase|wd)?|pwd|login|api key|access key|secret key|token|secret|mot de passe|contrase(?:ñ|n\u0303?)a|passwort|has(?:ł|l)o|senha|wachtwoord|l(?:ö|o\u0308?)senord|adgangskode|passord|kennwort|palavra[- ]passe|parola d['’]ordine)(?:\s(?:for|of|to|on|at|in|du|de|pour)(?:\s[^\s:=]{1,30}){1,4}?)?(?:\s(?:is|was|est)(?:\s(?:now|currently|still))?|(?:\s(?:is|was|has been))?\s(?:changed|set|reset|updated)\sto|\s?[:=])\s["'\x60]?)`
  + String.raw`(?![^\s[]{0,64}\[REDACTED|\d+-?[a-z]+\b|\d{4}-\d\d|[~.]{0,2}/|[a-z]{2,10}://|[^\s@]{1,64}@[^\s@]{1,64}\.[a-z]|(?:[a-z0-9-]{1,63}\.){1,5}[a-z]{2,10}\b(?!\S*[!$%^&*]))`
  + String.raw`(?=[^\s]{0,64}[A-Za-z])(?=[^\s]{0,64}(?:[0-9]|[!@#$%^&*+=?][^\s.,;:!?"')]))[^\s"'\x60]{5,200}[^\s"'\x60.,)]`;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-{5}BEGIN [A-Z ]{0,40}PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [A-Z ]{0,40}PRIVATE KEY-{5}|$)/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g, "[REDACTED_STRIPE_KEY]"],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, "[REDACTED_GOOGLE_KEY]"],
  [/(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,100}:)[^\s@/]{1,200}(?=@)/gi, "$1[REDACTED]"],
  [/Bearer\s+[A-Za-z0-9+/_=.-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{10,}\b/g, "sk-[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, "ghp_[REDACTED]"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  [new RegExp(`([?&]${SECRET_KEY_NAME}=)[^&\\s]+`, "gi"), "$1[REDACTED]"],
  [new RegExp(`(\\b["']?${SECRET_KEY_NAME}["']?\\s*=\\s*)(?:"[^"]*"|'[^']*'|(?:[^"',\\s}\\n]|[,}](?!\\s|["']|$|[A-Za-z0-9_-]{1,64}["']?\\s?[:=]))+)`, "gi"), "$1[REDACTED]"],
  [new RegExp(`(\\b["']?(?!(?![A-Za-z0-9_-]{0,64}(?:pass|secret|private))[A-Za-z0-9_-]{0,64}(?:token|api[_-]?key)["']?\\s{0,4}:\\s{0,4}[a-z]{1,40} [a-z])${SECRET_KEY_NAME}["']?\\s*:(?!\\s*(?:must|should|needs? to|has to|have to|they)\\s+[a-z])\\s*)(?:"[^"]*"|'[^']*'|(?:[^,}\\n.!]|[.!](?!\\s)|[,}](?!\\s|["']|$|[A-Za-z0-9_-]{1,64}["']?\\s?[:=]))+!*)`, "gi"), "$1[REDACTED]"],
  [new RegExp(SECRET_IN_PROSE, "gi"), "$1[REDACTED]"],
];

const memoryStores = ["sensory", "episodic", "semantic", "procedural", "prospective"] as const;
const memoryCategories = [
  "decision", "lesson", "person", "rule", "event", "fact", "goal", "skill", "workflow", "conversation",
] as const;
const recallModes = ["general", "decision", "project", "people", "workflow", "conversation"] as const;

export type ToolRoute = { method: "GET" | "POST" | "PATCH" | "DELETE"; path: string };

export type ToolContract = {
  name: string;
  title: string;
  description: string;
  route: ToolRoute;
  trimmer: string;
  input: Record<string, z.ZodType<any>>;
  annotations?: Tool["annotations"];
};

/** Preserve the draft-7 input contract across Zod versions. */
export function toolInputSchema(input: ToolContract["input"]): Tool["inputSchema"] {
  return z.toJSONSchema(z.object(input), {
    target: "draft-7",
    io: "input",
    override: ({ jsonSchema }) => {
      if (jsonSchema.type === "object" && jsonSchema.additionalProperties === undefined) {
        jsonSchema.additionalProperties = false;
      }
      // Zod 4 emits implicit JavaScript safe-integer bounds, unlike Zod 3.
      if (jsonSchema.type === "integer") {
        if (jsonSchema.maximum === Number.MAX_SAFE_INTEGER) delete jsonSchema.maximum;
        if (jsonSchema.minimum === Number.MIN_SAFE_INTEGER) delete jsonSchema.minimum;
      }
    },
  }) as Tool["inputSchema"];
}

/** Cut recall memory content at `max` characters. `truncated` is set only when the text is cut. */
export function applyRecallContentLimit(
  text: string | undefined,
  max = RECALL_MEMORY_CONTENT_MAX,
): { content: string; truncated?: true } {
  const value = typeof text === "string" ? text : "";
  if (value.length <= max) return { content: value };
  // Cut by code point to avoid splitting a surrogate pair.
  const chars = [...value];
  if (chars.length <= max) return { content: value };
  // If the last full code point at max-1 starts a surrogate pair, cut one
  // code point earlier so we never emit a lone surrogate.
  const lastChar = chars[max - 1];
  const cp = lastChar ? lastChar.codePointAt(0) : undefined;
  if (cp !== undefined && cp >= 0xd800 && cp <= 0xdbff) {
    return { content: chars.slice(0, max - 1).join(""), truncated: true };
  }
  return { content: chars.slice(0, max).join(""), truncated: true };
}

/** Redact likely secrets from recalled message text using the hosted bridge patterns. */
export function redactRecallMessageText(text: string | undefined): string {
  const normalizedText = typeof text === "string" ? text : "";
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), normalizedText);
}

/**
 * A redacted message cut to `max` characters. When the first query word it holds lies past the cut, the excerpt is centred on
 * that word instead of the start, with "…" on each cut side.
 */
export function messageExcerpt(text: string | undefined, max: number, query?: string): string {
  const redacted = redactRecallMessageText(text);
  const chars = [...redacted];
  if (chars.length <= max) return redacted;
  const words = (query ?? "").normalize("NFKC").match(/[\p{L}\p{N}]+/gu) ?? [];
  const telling = words.filter((word) => word.length >= 4 || /\p{N}/u.test(word));
  const pool = (telling.length > 0 ? telling : words).map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const found = pool.length > 0 ? new RegExp(`(?<![\\p{L}\\p{N}])(?:${pool.join("|")})`, "iu").exec(redacted) : null;
  const at = found ? [...redacted.slice(0, found.index)].length : -1;
  const length = found ? [...found[0]].length : 0;
  if (at < 0 || at + length <= max) return `${chars.slice(0, max).join("")}…`;
  const end = Math.min(chars.length, at + length + Math.floor((max - length) / 2));
  const start = Math.max(0, end - max);
  return `${start > 0 ? "…" : ""}${chars.slice(start, start + max).join("")}${start + max < chars.length ? "…" : ""}`;
}

/** Trim one recalled message to the shared hosted shape and bounded excerpt, centred on the query when it is given. */
export function trimRecallMessage(message: any, contentMax = RECALL_MESSAGE_CONTENT_MAX, query?: string) {
  return {
    messageId: message.messageId ?? message._id,
    role: message.role,
    content: messageExcerpt(message.content, contentMax, query),
    channel: message.channel,
    sessionKey: message.sessionKey,
    timestamp: message.timestamp,
    score: message.score,
    ...(Array.isArray(message.subjects) && message.subjects.length > 0
      ? { subjects: message.subjects }
      : {}),
    ...(typeof message.relevance === "number" ? { relevance: message.relevance } : {}),
  };
}

/** Trim valid recalled message rows and ignore malformed backend entries. */
export function trimRecallMessages(rows: unknown, contentMax = RECALL_MESSAGE_CONTENT_MAX) {
  if (!Array.isArray(rows)) return [];
  return rows
    .filter((row) => row !== null && typeof row === "object" && !Array.isArray(row))
    .map((row) => trimRecallMessage(row, contentMax));
}

/** The backend's hint for a search without channel that found nothing, as a field to spread into a result. */
export function channelHintOf(raw: unknown): { channelHint?: string } {
  const hint = raw !== null && typeof raw === "object" ? (raw as { channelHint?: unknown }).channelHint : undefined;
  return typeof hint === "string" ? { channelHint: hint } : {};
}

/** Drop `contradictionCheck` from a write response. The check no longer exists; the API still sends the field for old clients. */
export function trimWriteResponse<T>(result: T): T {
  if (!result || typeof result !== "object" || !("contradictionCheck" in result)) return result;
  const { contradictionCheck: _removed, ...rest } = result as Record<string, unknown>;
  return rest as T;
}

const KNOWLEDGE_HIT_FIELDS = [
  "memoryId", "title", "content", "store", "category", "tags", "createdAt", "sourceRole", "metadata", "vectorScore", "textMatchScore", "passage",
];

const withoutOwner = ({ userId: _owner, _creationTime: _created, ...base }: Record<string, any>) => base;

/** The refusal when a name fits several knowledge bases, with what the caller needs to choose one. */
export function ambiguousNameMessage(matches: Array<{ _id: string; scope?: string; isActive?: boolean }>): string {
  const listed = matches.slice(0, 5).map((kb) => {
    const notes = [kb.scope ? `scope ${kb.scope}` : "", kb.isActive === false ? "archived" : ""].filter(Boolean);
    return kb._id + (notes.length ? ` (${notes.join(", ")})` : "");
  });
  return `Ambiguous name: ${matches.length} knowledge bases have it. Use knowledgeBaseId with one of: ${listed.join(", ")}`;
}

/** The base a name picks: the only active one with that name, else the only archived one. Several in either case are ambiguous. */
export function pickKnowledgeBaseByName<T extends { _id: string; name?: unknown; scope?: string; isActive?: boolean }>(bases: T[], name: string): T | undefined {
  const wanted = name.trim().toLowerCase();
  const matches = bases.filter((kb) => typeof kb?.name === "string" && kb.name.trim().toLowerCase() === wanted);
  const active = matches.filter((kb) => kb.isActive !== false);
  const pool = active.length > 0 ? active : matches;
  if (pool.length > 1) throw new Error(ambiguousNameMessage(pool));
  return pool[0];
}

/** What the knowledge-base tools answer: bases without their owner's account id, and hits without the ranking internals. */
export function trimKnowledgeResponse<T>(response: T): T {
  if (!response || typeof response !== "object") return response;
  const { knowledgeBase, knowledgeBases, memories, ...rest } = response as Record<string, any>;
  return {
    ...rest,
    ...(knowledgeBase ? { knowledgeBase: withoutOwner(knowledgeBase) } : {}),
    ...(Array.isArray(knowledgeBases) ? { knowledgeBases: knowledgeBases.map(withoutOwner) } : {}),
    ...(Array.isArray(memories)
      ? { memories: memories.map((hit) => Object.fromEntries(KNOWLEDGE_HIT_FIELDS.filter((key) => hit?.[key] !== undefined).map((key) => [key, hit[key]]))) }
      : {}),
  } as T;
}

/** A trimmed write response with `relatedExisting` capped at three rows. */
export function trimRememberResponse<T>(response: T): T {
  const result = trimWriteResponse(response);
  if (!result || typeof result !== "object") return result;
  const record = result as Record<string, unknown>;
  if (!("relatedExisting" in record)) return result;
  const related = Array.isArray(record.relatedExisting)
    ? record.relatedExisting.slice(0, 3).map((item) => {
        const row = (item ?? {}) as Record<string, unknown>;
        return { memoryId: row.memoryId, title: row.title, createdAt: row.createdAt };
      })
    : record.relatedExisting;
  return { ...record, relatedExisting: related } as T;
}

// Clients use these to decide which calls need the user's approval.
const READS = { readOnlyHint: true, openWorldHint: false };
/** Overwrites, archives or opens up something that exists. */
const CHANGES = { readOnlyHint: false, destructiveHint: true, openWorldHint: false };
const ADDS = { readOnlyHint: false, destructiveHint: false, openWorldHint: false };

const scopeFields = {
  channel: z.string().optional().describe("Channel or peer scope. A channel such as coder:general also returns memories saved to its parts, coder or general; a group or numeric-peer channel such as slack:123 returns only its own. Memories saved without a channel are returned with no channel or a bare channel such as general, and left out for any channel with a colon"),
  sessionKey: z.string().optional().describe("Session key for transcript-aware recall"),
  agentId: z.string().optional().describe("Agent identifier for scoped KB visibility and source-role ranking"),
  projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Memories of other projects are left out"),
  repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
};

export const crystal_recall: ToolContract = {
  name: "crystal_recall",
  title: "Recall memories",
  description: "Lean semantic and lexical recall over durable Memory Crystal memories. Use crystal_query_knowledge_base for explicit named reference corpora and pass agentId/projectId/repoSlug when scoped. Memory content over 600 characters is cut and flagged truncated; call crystal_get_memory with the memoryId, and the channel and projectId of this recall, for the full text. possiblyOutdatedBy names a newer memory that reads as an update of this one: compare the two, and trust the newer one if both are about the same thing. diagnostics.coverage.quality and missingTerms say how far to trust the answer. Text that looks like a password, key or token is returned as [REDACTED]. The message lane returns bounded short-term message matches; retrieval.messageMatchesAvailable is a lower bound capped at messageLimit + 1, and retrieval.messageScan reports scan coverage. messageLimit controls returned matches (0 disables them; default 3, maximum 10). turnId excludes a matching user message from that capture turn when it falls within the own-prompt suppression window; excludeRecentMessagesMs widens that window in milliseconds (effective default at least 120 seconds, backend maximum 24 hours).",
  route: { method: "POST", path: "/api/mcp/recall" },
  trimmer: "trimRecallResponse",
  annotations: READS,
  input: {
    query: z.string().min(1).describe("Search query"),
    mode: z.enum(recallModes).optional().describe(
      "Recall mode preset. A mode slightly prefers some categories in the ranking and leaves nothing out; use categories or stores to filter. 'decision': decisions, lessons, rules. 'project': goals, workflows, skills, decisions, facts. 'people': people, decisions, events. 'workflow': workflows, skills, rules, lessons. 'conversation': conversation and event context. Default: 'general'.",
    ),
    stores: z.array(z.enum(memoryStores)).optional().describe("Filter by memory stores"),
    categories: z.array(z.enum(memoryCategories)).optional().describe("Filter by categories"),
    tags: z.array(z.string()).optional().describe("Filter by tags"),
    limit: z.number().int().min(1).max(20).optional().meta({ default: DEFAULT_RECALL_LIMIT }).describe("Maximum results"),
    agentPool: z.enum(["account", "layer", "agent"]).optional().describe("Memory pool: account, agent layer plus shared overlay (layer), or agent layer alone (agent). MCP defaults to layer; without an operator policy all modes use the account pool. Relevance control, not security."),
    messageLimit: z.number().int().min(0).max(10).optional().describe("Maximum message matches (0 disables them; default 3, maximum 10)"),
    turnId: z.string().optional().describe("Current capture turn id; a matching user message within the own-prompt suppression window is excluded"),
    excludeRecentMessagesMs: z.number().int().min(0).optional().describe("Widen the own-prompt echo suppression window in milliseconds; its effective default is at least 120 seconds, with a backend maximum of 24 hours"),
    ...scopeFields,
    scopeToSession: z.boolean().optional().describe(
      "Opt-in. When true and a sessionKey is supplied, leave out memories that came from another session's messages. Memories saved directly, without a source message, are kept. Off by default.",
    ),
  },
};

export const crystal_remember: ToolContract = {
  name: "crystal_remember",
  title: "Remember",
  description: "Create a Memory Crystal memory. The response includes relatedExisting: up to three active same-scope memories with the same title, or whose title or content is lexically similar. When a memory with the same title and text is already saved, that memory is returned with deduped: true instead of a second copy; spacing may differ, and so may a closing full stop on the title. A copy whose text differs only in a closing full stop is merged into the older memory shortly after the save. A change in case, punctuation, wording or number format is saved as its own memory. Read warnings in the response, for example when part of the text will be masked as a secret. Use crystal_supersede to replace a stale memory instead of saving a duplicate.",
  route: { method: "POST", path: "/api/mcp/capture" },
  trimmer: "trimRememberResponse",
  annotations: ADDS,
  input: {
    title: z.string().min(5).max(500).describe("Short descriptive title, 5 to 500 characters; under 80 reads best"),
    content: z.string().min(1).max(50000).describe("Memory content, at most 50,000 characters"),
    store: z.enum(memoryStores).describe("Memory store. Store sensory with category conversation is refused: conversation transcripts are kept as messages. Save a conversation as episodic"),
    category: z.enum(memoryCategories).describe("Memory category"),
    tags: z.array(z.string()).optional().describe("Tags for the memory: at most 50, each up to 100 characters"),
    confidence: z.number().min(0).max(1).optional().describe("Confidence score 0-1"),
    valence: z.number().min(-1).max(1).optional().describe("Emotional valence -1 to 1"),
    arousal: z.number().min(0).max(1).optional().describe("Arousal level 0-1"),
    channel: z.string().optional().describe("Channel or peer scope. A memory saved with a channel is found by calls with that channel, and one saved to general or coder also by calls with coder:general (not by group or numeric-peer channels). Leave it out to save it without a channel: calls with no channel or a bare channel such as general find it, calls with a channel that has a colon do not"),
    agentId: z.string().optional().describe("Agent/profile identifier to store in metadata"),
    projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Recall for other projects leaves this memory out"),
    repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
  },
};

export const crystal_update: ToolContract = {
  name: "crystal_update",
  title: "Update memory",
  description:
    "Update an existing Memory Crystal memory in place. Use for correcting or enriching the same memory without creating a replacement. A title, content, metadata, tags or actionTriggers value containing a redaction placeholder such as [REDACTED] (as returned by memory reads) is refused with 409 redacted_content_write when the stored field holds a secret, so a read-modify-write cannot overwrite it; set allowRedactedContent: true to write the placeholder deliberately.",
  route: { method: "POST", path: "/api/mcp/update" },
  trimmer: "none",
  annotations: CHANGES,
  input: {
    memoryId: z.string().min(1).describe("Memory ID to update"),
    title: z.string().optional().describe("Updated title, at most 500 characters"),
    content: z.string().optional().describe("Updated content, at most 50,000 characters"),
    metadata: z.string().optional().describe("Updated metadata"),
    tags: z.array(z.string()).optional().describe("Updated tags"),
    store: z.enum(memoryStores).optional().describe("Updated memory store"),
    category: z.enum(memoryCategories).optional().describe("Updated memory category"),
    confidence: z.number().min(0).max(1).optional().describe("Confidence score 0-1"),
    strength: z.number().min(0).max(1).optional().describe("Strength score 0-1"),
    valence: z.number().min(-1).max(1).optional().describe("Emotional valence -1 to 1"),
    arousal: z.number().min(0).max(1).optional().describe("Arousal level 0-1"),
    actionTriggers: z.array(z.string()).optional().describe("Tool names that should surface this memory before execution"),
    channel: z.string().optional().describe("New stored channel for the memory (re-homes it); use scopeChannel for visibility scope"),
    scopeChannel: z.string().optional().describe("Channel or peer scope for visibility enforcement; the stored channel is unchanged"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Visibility scope: a memory of another project is not found. The stored project is unchanged"),
    repoSlug: z.string().optional().describe("Repository slug, as another way to name the project"),
    allowRedactedContent: z
      .boolean()
      .optional()
      .describe("Set true to deliberately write text containing a redaction placeholder over a stored secret. Sent only when true."),
  },
};

export const crystal_supersede: ToolContract = {
  name: "crystal_supersede",
  title: "Supersede memory",
  description:
    "Atomically replace a stale or incorrect memory with a successor. The old memory is archived and linked to the new memory. A title, content, metadata, tags or actionTriggers value containing a redaction placeholder such as [REDACTED] (as returned by memory reads) is refused with 409 redacted_content_write when the old memory stores a secret in that field, so a read-modify-write cannot overwrite it; set allowRedactedContent: true to write the placeholder deliberately.",
  route: { method: "POST", path: "/api/mcp/supersede" },
  trimmer: "none",
  annotations: CHANGES,
  input: {
    oldMemoryId: z.string().min(1).describe("Memory ID to replace"),
    title: z.string().min(5).max(500).describe("Successor memory title, 5 to 500 characters"),
    content: z.string().min(1).max(50000).describe("Successor memory content"),
    store: z.enum(memoryStores).optional().describe("Successor memory store"),
    category: z.enum(memoryCategories).optional().describe("Successor memory category"),
    tags: z.array(z.string()).optional().describe("Successor tags"),
    metadata: z.string().optional().describe("Successor metadata"),
    confidence: z.number().min(0).max(1).optional().describe("Confidence score 0-1"),
    strength: z.number().min(0).max(1).optional().describe("Strength score 0-1"),
    valence: z.number().min(-1).max(1).optional().describe("Emotional valence -1 to 1"),
    arousal: z.number().min(0).max(1).optional().describe("Arousal level 0-1"),
    actionTriggers: z.array(z.string()).optional().describe("Tool names that should surface this memory before execution"),
    channel: z.string().optional().describe("Stored channel for the successor (defaults to the old memory's channel); use scopeChannel for visibility scope"),
    scopeChannel: z.string().optional().describe("Channel or peer scope for visibility enforcement on the old memory"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Visibility scope on the old memory: a memory of another project is not found. The stored project is unchanged"),
    repoSlug: z.string().optional().describe("Repository slug, as another way to name the project"),
    reason: z.string().optional().describe("Reason for superseding the old memory"),
    allowRedactedContent: z
      .boolean()
      .optional()
      .describe("Set true to deliberately write text containing a redaction placeholder over a secret stored in the old memory. Sent only when true."),
  },
};

export const crystal_recent: ToolContract = {
  name: "crystal_recent",
  title: "Recent messages",
  description: "Fetch the most recent short-term messages, optionally bounded to a time window (sinceMs/fromMs/toMs epoch ms or startDate/endDate ISO) and scoped to a channel. Use crystal_search_messages when the question is lexical relevance rather than recency.",
  route: { method: "POST", path: "/api/mcp/recent-messages" },
  trimmer: "trimMessage",
  annotations: READS,
  input: {
    limit: z.number().int().min(1).max(100).optional().meta({ default: 20 }).describe("Maximum messages"),
    channel: z.string().optional().describe("Filter by channel"),
    sessionKey: z.string().optional().describe("Filter by exact session key"),
    sinceMs: z.number().optional().describe("Lower time bound (epoch ms). Alias of fromMs."),
    fromMs: z.number().optional().describe("Lower time bound of the window (epoch ms)."),
    toMs: z.number().optional().describe("Upper time bound of the window (epoch ms)."),
    startDate: z.string().optional().describe("Lower time bound as an ISO date or datetime."),
    endDate: z.string().optional().describe("Upper time bound as an ISO date or datetime."),
    order: z.enum(["chronological", "newest"]).optional().describe("Return messages in chronological order or newest first"),
  },
};

export const crystal_search_messages: ToolContract = {
  name: "crystal_search_messages",
  title: "Search messages",
  description: "Lexical search over retained short-term messages. It does not embed the query. Messages of a private channel are found only when channel names it. Scope with channel and sessionKey, bound a window with sinceMs, fromMs, toMs, startDate, or endDate, and page with offset (response.pagination.hasMore/nextOffset). Never assume the first page is complete; walk all pages before asserting a date range is empty. It is not graph-ranked broad recall.",
  route: { method: "POST", path: "/api/mcp/search-messages" },
  trimmer: "trimMessage",
  annotations: READS,
  input: {
    query: z.string().min(1).describe("Search query"),
    limit: z.number().int().min(1).max(100).optional().meta({ default: 10 }).describe("Maximum results"),
    channel: z.string().optional().describe("Filter by exact channel or peer scope"),
    sessionKey: z.string().optional().describe("Filter by exact session key"),
    sinceMs: z.number().optional().describe("Lower time bound (epoch ms). Alias of fromMs."),
    fromMs: z.number().optional().describe("Lower time bound of the window (epoch ms)."),
    toMs: z.number().optional().describe("Upper time bound of the window (epoch ms)."),
    startDate: z.string().optional().describe("Lower time bound as an ISO date or datetime."),
    endDate: z.string().optional().describe("Upper time bound as an ISO date or datetime."),
    offset: z.number().int().min(0).optional().describe("Skip this many ranked results for pagination; use response.pagination.nextOffset to walk the full set."),
  },
};

export const crystal_what_do_i_know: ToolContract = {
  name: "crystal_what_do_i_know",
  title: "What do I know",
  description: "Broad bounded topic scan over durable Memory Crystal memories. Use for planning context; use KB query for named reference corpora.",
  route: { method: "POST", path: "/api/mcp/recall" },
  trimmer: "trimRecallResponse",
  annotations: READS,
  input: {
    topic: z.string().min(3).describe("Topic to scan"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum results"),
    stores: z.array(z.enum(memoryStores)).optional().describe("Filter by stores"),
    tags: z.array(z.string()).optional().describe("Filter by tags"),
    ...scopeFields,
  },
};

export const crystal_why_did_we: ToolContract = {
  name: "crystal_why_did_we",
  title: "Why did we",
  description: "Decision archaeology across Memory Crystal decision memories.",
  route: { method: "POST", path: "/api/mcp/recall" },
  trimmer: "trimRecallResponse",
  annotations: READS,
  input: {
    decision: z.string().min(3).describe("The decision to investigate"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum results"),
    channel: z.string().optional().describe("Filter recall to a channel or peer scope"),
    sessionKey: z.string().optional().describe("Session key for transcript-aware recall"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Memories of other projects are left out"),
    repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
  },
};

export const crystal_forget: ToolContract = {
  name: "crystal_forget",
  title: "Forget memory",
  description: "Archive or permanently delete a memory. Use archive (permanent=false, the default) to take it out of recall; it stays readable by its ID, but no tool puts it back. Use permanent=true only when you are certain the memory should be irretrievably deleted.",
  route: { method: "POST", path: "/api/mcp/forget" },
  trimmer: "none",
  annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: false },
  input: {
    memoryId: z.string().min(1).describe("The memory ID to archive"),
    permanent: z.boolean().optional().describe("Permanently delete instead of archiving"),
    reason: z.string().optional().describe("Optional reason recorded with the archive or delete"),
    channel: z.string().optional().describe("Channel or peer scope for visibility enforcement"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Visibility scope: a memory of another project is not found. The stored project is unchanged"),
    repoSlug: z.string().optional().describe("Repository slug, as another way to name the project"),
  },
};

export const crystal_stats: ToolContract = {
  name: "crystal_stats",
  title: "Memory stats",
  description: "Get Memory Crystal usage statistics: store counts, archive count, and account identity. This is not the liveness check; use crystal_health for that. channel is accepted and forwarded; the statistics are account-wide.",
  route: { method: "GET", path: "/api/mcp/stats" },
  trimmer: "none",
  annotations: READS,
  input: {
    channel: z.string().optional().describe("Accepted and forwarded. Statistics stay account-wide."),
  },
};

export const crystal_checkpoint: ToolContract = {
  name: "crystal_checkpoint",
  title: "Create checkpoint",
  description: "Create a manual Memory Crystal checkpoint only when the user explicitly asks for a checkpoint or backup, or list checkpoints when mode is list. Creating one needs a label. Checkpoints are bounded durable-memory backups. The backend currently ignores createdBy and semanticSummary.",
  route: { method: "POST", path: "/api/mcp/checkpoint" },
  trimmer: "none",
  annotations: ADDS,
  input: {
    mode: z.enum(["create", "list"]).optional().describe("create (default) or list"),
    label: z.string().optional().describe("Short name for the checkpoint. Required unless mode is list"),
    description: z.string().optional().describe("Longer description"),
    memoryIds: z.array(z.string()).optional().describe("Memory ids included in the checkpoint"),
    sessionId: z.string().optional().describe("Alias of sessionKey"),
    sessionKey: z.string().optional().describe("Session key stored on a new checkpoint as a label; it does not choose which memories are copied. With mode list, lists only checkpoints with this session key"),
    semanticSummary: z.string().optional().describe("Optional semantic summary; the backend currently ignores this field"),
    tags: z.array(z.string()).optional().describe("Checkpoint tags"),
    limit: z.number().int().min(1).max(100).optional().describe("Maximum checkpoints to list"),
    createdBy: z.string().optional().describe("Optional creator label; the backend currently ignores this field"),
    channel: z.string().optional().describe("Channel identifier"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility in listed summaries"),
  },
};

export const crystal_wake: ToolContract = {
  name: "crystal_wake",
  title: "Wake briefing",
  description: "Get an opening briefing for the current memory session.",
  route: { method: "POST", path: "/api/mcp/wake" },
  trimmer: "trimWake",
  annotations: READS,
  input: {
    channel: z.string().optional().describe("Channel identifier"),
    agentId: z.string().optional().describe("Agent identifier for scoped KB visibility"),
  },
};

export const crystal_preflight: ToolContract = {
  name: "crystal_preflight",
  title: "Pre-flight check",
  description: "ALWAYS call this before any config change, API write, file deletion, external message send, or production system modification. Bounded recall of scoped rules, lessons, and past decisions. Pass projectId/repoSlug for repo-specific work.",
  route: { method: "POST", path: "/api/mcp/recall" },
  trimmer: "trimRecallResponse",
  annotations: READS,
  input: {
    action: z.string().min(3).describe("Description of the action you are about to take"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum results"),
    channel: z.string().optional().describe("Filter recall to a channel or peer scope"),
    sessionKey: z.string().optional().describe("Session key for transcript-aware recall"),
    agentId: z.string().optional().describe("Agent identifier for scoped KB visibility"),
    projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Rules of other projects are left out"),
    repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
  },
};

export const crystal_trace: ToolContract = {
  name: "crystal_trace",
  title: "Crystal Trace",
  description: "Trace a memory back to its source conversation. Returns the conversation snapshot that created this memory.",
  route: { method: "POST", path: "/api/mcp/trace" },
  trimmer: "none",
  annotations: READS,
  input: {
    memoryId: z.string().min(1).describe("The memory ID to trace"),
    channel: z.string().optional().describe("Channel or peer scope for visibility enforcement"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Memories of other projects are left out"),
    repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
  },
};

export const crystal_get_memory: ToolContract = {
  name: "crystal_get_memory",
  title: "Get full memory",
  description: "Fetch a memory's full text. Use after crystal_recall returns a result flagged truncated to read the complete memory, with the same channel and projectId as that recall.",
  route: { method: "POST", path: "/api/mcp/memory" },
  trimmer: "none",
  annotations: READS,
  input: {
    memoryId: z.string().min(1).describe("The memory ID to fetch"),
    channel: z.string().optional().describe("Channel or peer scope for visibility enforcement"),
    agentId: z.string().optional().describe("Agent identifier for knowledge-base visibility"),
    projectId: z.string().optional().describe("Project name or ID, spelled the same way each time. Memories of other projects are left out"),
    repoSlug: z.string().optional().describe("Repository slug for automatic project-store scoping"),
  },
};

export const crystal_create_knowledge_base: ToolContract = {
  name: "crystal_create_knowledge_base",
  title: "Create knowledge base",
  description: "Create a Memory Crystal knowledge base for reference material. Set sourceRole for canonical references, voice/style corpora, persona guardrails, or client context.",
  route: { method: "POST", path: "/api/knowledge-bases" },
  trimmer: "none",
  annotations: ADDS,
  input: {
    name: z.string().describe("Knowledge base name"),
    description: z.string().optional().describe("Optional knowledge base description"),
    scope: z.string().optional().describe("Optional scope for tenant or agent grouping"),
    sourceType: z.string().optional().describe("Optional source type"),
    sourceRole: z.string().optional().describe("Optional source role, e.g. canonical_reference, voice_style, client_context"),
    agentId: z.string().optional().describe("Optional agent identifier"),
    agentIds: z.array(z.string()).optional().describe("Optional agent allowlist"),
    channel: z.string().optional().describe("Optional channel, used as the scope when scope is left out"),
    peerScopePolicy: z.enum(["strict", "permissive"]).optional().describe("Peer scope policy for the knowledge base"),
  },
};

export const crystal_list_knowledge_bases: ToolContract = {
  name: "crystal_list_knowledge_bases",
  title: "List knowledge bases",
  description: "List available Memory Crystal knowledge bases, including scoped collections. Empty results can reflect agent/scope/peer-policy visibility, not just missing rows.",
  route: { method: "GET", path: "/api/knowledge-bases" },
  trimmer: "none",
  annotations: READS,
  input: {
    includeInactive: z.boolean().optional().meta({ default: false }).describe("Include inactive knowledge bases"),
    scope: z.string().optional().describe("Optional scope filter"),
    agentId: z.string().optional().describe("Optional agent filter"),
    channel: z.string().optional().describe("Optional channel. Forwarded as the scope filter when scope is omitted."),
  },
};

export const crystal_list_knowledge_base_memories: ToolContract = {
  name: "crystal_list_knowledge_base_memories",
  title: "List knowledge base memories",
  description: "List a bounded page of memories in an owned knowledge base with real cursor pagination. Pass the previous response's continueCursor to fetch the next page until isDone is true.",
  route: { method: "GET", path: "/api/knowledge-bases/:id/memories" },
  trimmer: "none",
  annotations: READS,
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id. Give this or knowledgeBaseName"),
    knowledgeBaseName: z.string().optional().describe("Exact knowledge base name, used when knowledgeBaseId is omitted"),
    limit: z.number().int().min(1).max(200).optional().meta({ default: 100 }).describe("Memories per page"),
    cursor: z.string().optional().describe("continueCursor of the previous page; omit it for the first page"),
  },
};

export const crystal_empty_knowledge_base: ToolContract = {
  name: "crystal_empty_knowledge_base",
  title: "Empty knowledge base",
  description: "Delete every memory in an owned knowledge base while retaining its settings. Destructive: obtain explicit user approval first.",
  route: { method: "POST", path: "/api/knowledge-bases/:id/empty" },
  trimmer: "none",
  annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: false },
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id. Give this or knowledgeBaseName"),
    knowledgeBaseName: z.string().optional().describe("Exact knowledge base name, used when knowledgeBaseId is omitted"),
  },
};

export const crystal_delete_knowledge_base: ToolContract = {
  name: "crystal_delete_knowledge_base",
  title: "Delete knowledge base",
  description: "Delete an owned knowledge base: it is deactivated and every memory in it is archived, so none of it is listed or searched any more. Destructive: obtain explicit user approval first. Use crystal_empty_knowledge_base to remove the memories but keep the knowledge base and its settings.",
  route: { method: "DELETE", path: "/api/knowledge-bases/:id" },
  trimmer: "none",
  annotations: { destructiveHint: true, readOnlyHint: false, openWorldHint: false },
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id. Give this or knowledgeBaseName"),
    knowledgeBaseName: z.string().optional().describe("Exact knowledge base name, used when knowledgeBaseId is omitted"),
  },
};

export const crystal_set_knowledge_base_access: ToolContract = {
  name: "crystal_set_knowledge_base_access",
  title: "Set knowledge base access",
  description: "Assign or remove an agent, close a KB, or explicitly open it to every agent. add/remove use agentId or derive it from channel.",
  route: { method: "PATCH", path: "/api/knowledge-bases/:id" },
  trimmer: "none",
  annotations: CHANGES,
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id"),
    knowledgeBaseName: z.string().optional().describe("Exact knowledge base name"),
    action: z.enum(["add", "remove", "set", "open"]).describe("add or remove one agent, set the exact list of agents, or open the knowledge base to every agent"),
    agentId: z.string().optional().describe("Agent to add/remove; defaults from configured identity or channel"),
    agentIds: z.array(z.string()).optional().describe("Exact allowlist for action=set; [] closes the KB"),
    channel: z.string().optional().describe("Channel used to derive the current agent identity"),
  },
};

export const crystal_query_knowledge_base: ToolContract = {
  name: "crystal_query_knowledge_base",
  title: "Query knowledge base",
  description: "Search a specific Memory Crystal knowledge base. Use this for named reference/manual/voice-guide queries instead of broad recall.",
  route: { method: "POST", path: "/api/knowledge-bases/:id/query" },
  trimmer: "none",
  annotations: READS,
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id"),
    knowledgeBaseName: z.string().optional().describe("Exact knowledge base name"),
    query: z.string().describe("Search query"),
    limit: z.number().int().min(1).max(20).optional().describe("Maximum results"),
    agentId: z.string().optional().describe("Optional agent context"),
    channel: z.string().optional().describe("Optional scope/channel context"),
  },
};

export const crystal_import_knowledge: ToolContract = {
  name: "crystal_import_knowledge",
  title: "Import knowledge",
  description: "Import reference chunks into a specific Memory Crystal knowledge base. A chunk dedupeKey upserts: re-importing the same key replaces that chunk instead of appending a duplicate. The knowledge base must exist: create it with crystal_create_knowledge_base first. Only the npm (stdio) server creates a missing named base by itself.",
  route: { method: "POST", path: "/api/knowledge-bases/:id/import" },
  trimmer: "none",
  annotations: ADDS,
  input: {
    knowledgeBaseId: z.string().optional().describe("Knowledge base id"),
    knowledgeBaseName: z.string().optional().describe("Knowledge base name, resolved when id is omitted"),
    description: z.string().optional().describe("Description of a base this call creates (npm server only; the HTTP server ignores it)"),
    sourceType: z.string().optional().describe("Kind of source of a base this call creates, e.g. manual or transcript (npm server only; the HTTP server ignores it)"),
    sourceRole: z.string().optional().describe("Role of the source of a base this call creates, e.g. canonical_reference, voice_style, client_context (npm server only; the HTTP server ignores it)"),
    agentIds: z.array(z.string()).optional().describe("Agents allowed to use a base this call creates (npm server only; the HTTP server ignores it)"),
    scope: z.string().optional().describe("Tenant or agent group: both servers use it to find knowledgeBaseName, and the npm server gives it to a base this call creates"),
    chunks: z.array(z.object({
      content: z.string().describe("Chunk content"),
      title: z.string().optional().describe("Title of the chunk; metadata.title wins when both are given"),
      dedupeKey: z.string().optional().describe("Stable upsert key within this knowledge base"),
      metadata: z.object({
        title: z.string().optional().describe("Title of the chunk"),
        sourceUrl: z.string().optional().describe("Where the text came from"),
        chunkIndex: z.number().optional().describe("Position of the chunk in its document, from 0"),
        totalChunks: z.number().optional().describe("Number of chunks in the document"),
        sourceType: z.string().optional().describe("Kind of source"),
      }).optional(),
    })).describe("Knowledge chunks to import"),
  },
};

export const crystal_health: ToolContract = {
  name: "crystal_health",
  title: "Memory health",
  description: "Check authenticated liveness and the reported build identity. Provider and vector readiness may be unknown; no memory scan or hygiene worklist is performed.",
  route: { method: "POST", path: "/api/mcp/health" },
  trimmer: "none",
  annotations: READS,
  input: {
    limit: z.number().optional().describe("Deprecated compatibility argument; ignored"),
  },
};

export const MCP_TOOLS: Record<string, ToolContract> = {
  crystal_recall,
  crystal_remember,
  crystal_update,
  crystal_supersede,
  crystal_recent,
  crystal_search_messages,
  crystal_what_do_i_know,
  crystal_why_did_we,
  crystal_forget,
  crystal_stats,
  crystal_checkpoint,
  crystal_wake,
  crystal_preflight,
  crystal_trace,
  crystal_get_memory,
  crystal_create_knowledge_base,
  crystal_list_knowledge_bases,
  crystal_list_knowledge_base_memories,
  crystal_empty_knowledge_base,
  crystal_delete_knowledge_base,
  crystal_set_knowledge_base_access,
  crystal_query_knowledge_base,
  crystal_import_knowledge,
  crystal_health,
};

/** Tools that stay on the stdio npm server and are not registered by the hosted server. */
export const STDIO_ONLY_TOOL_NAMES = [
  "crystal_edit",
  "crystal_research_create_collection",
  "crystal_research_ingest",
  "crystal_research_status",
  "crystal_research_query",
  "crystal_research_trace",
  "crystal_research_promote",
] as const;

// Code Mode result schemas (ILL-1649), one per declaration in codeModeResultTypes.d.ts that a method
// returns; mcp-server/tests/code-mode-typed-discovery.test.mjs checks that each matches its declaration.
// Hybrid execute validates every host result with its method's schema before the guest sees it, and offers
// only methods that have one. Fields beyond the declaration are allowed and passed through unchanged.
const memoryStore = z.enum(memoryStores);
const memoryCategory = z.enum(memoryCategories);
const recallMemory = z.object({
  memoryId: z.string(),
  title: z.string(),
  content: z.string(),
  truncated: z.literal(true).optional(),
  store: memoryStore,
  category: memoryCategory,
  tags: z.array(z.string()),
  score: z.number().optional(),
  createdAt: z.number().optional(),
  source: z.string().optional(),
  age: z.string().optional(),
  stale: z.literal(true).optional(),
  contradicted: z.literal(true).optional(),
  superseded: z.literal(true).optional(),
  possiblyOutdatedBy: z.string().optional(),
  channel: z.string().optional(),
  passage: z.string().optional(),
  relevance: z.number().optional(),
});
const recallMessage = z.object({
  messageId: z.string(),
  role: z.string(),
  content: z.string(),
  channel: z.string().optional(),
  sessionKey: z.string().optional(),
  timestamp: z.number().optional(),
  score: z.number().optional(),
  relevance: z.number().optional(),
});
const recallResult = z.object({
  memories: z.array(recallMemory),
  messageMatches: z.array(recallMessage),
  degraded: z.boolean().optional(),
  retrieval: z.record(z.string(), z.unknown()).optional(),
  warnings: z.unknown().optional(),
  channelHint: z.string().optional(),
  diagnostics: z.object({ coverage: z.object({ quality: z.enum(["strong", "weak", "none"]), note: z.string().optional(), missingTerms: z.array(z.string()).optional() }).optional() }).optional(),
});
const optionalString = z.string().optional();
const optionalNumber = z.number().optional();
const buildInfo = z.object({
  commit: z.string(),
  dirty: z.boolean(),
  builtAt: z.string().nullable(),
  source: z.string(),
});
const checkpointLimits = { allowance: z.number(), retainedCount: z.number(), snapshotCap: z.number(), tier: z.string() };
const knowledgeBase = z.object({
  _id: z.string(),
  name: z.string(),
  description: optionalString,
  isActive: z.boolean(),
  memoryCount: z.number(),
  totalChars: optionalNumber,
  agentIds: z.array(z.string()).optional(),
  scope: optionalString,
  sourceType: optionalString,
  sourceRole: optionalString,
  peerScopePolicy: z.enum(["strict", "permissive"]).optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const CODE_MODE_RESULT_SCHEMAS = {
  RecallResult: recallResult,
  TraceResult: z.object({
    memory: z.object({ title: z.string(), content: z.string(), store: memoryStore, category: memoryCategory }),
    snapshot: z.union([z.null(), z.object({
      messages: z.array(z.object({ role: z.string(), content: z.string(), timestamp: optionalNumber })),
      messageCount: z.number(),
      omittedCount: z.number(),
      createdAt: optionalNumber,
      reason: optionalString,
    })]),
    reason: optionalString,
  }),
  GetMemoryResult: z.object({
    memory: z.object({
      id: z.string(),
      title: z.string(),
      content: z.string(),
      store: memoryStore,
      category: memoryCategory,
      tags: z.array(z.string()),
      metadata: optionalString,
      createdAt: z.number(),
      lastAccessedAt: optionalNumber,
      accessCount: optionalNumber,
      strength: optionalNumber,
      confidence: optionalNumber,
      source: optionalString,
      channel: optionalString,
      archived: z.boolean().optional(),
      supersedesMemoryId: optionalString,
      supersededByMemoryId: optionalString,
      supersededAt: optionalNumber,
    }),
  }),
  WhyDidWeResult: z.union([
    recallResult,
    z.object({
      decision: z.string(),
      reasoning: z.string(),
      relatedMemories: z.tuple([]),
      fallbackMemories: z.array(recallMemory).max(5),
    }),
  ]),
  HealthResult: z.object({
    ok: z.boolean(),
    status: z.string(),
    version: z.string(),
    computedAt: z.number(),
    readiness: z.string(),
    checks: z.record(z.string(), z.string()),
    planes: z.record(z.string(), z.string()),
    build: buildInfo,
    serverBuild: buildInfo.optional(),
  }),
  AccountStats: z.object({
    total: z.number(),
    archived: z.number(),
    byStore: z.record(z.string(), z.number()),
    apiKeyLabel: z.string().nullable(),
    account: z.object({ userId: z.string(), email: z.string().nullable(), name: z.string().nullable() }),
  }),
  CheckpointResult: z.union([
    z.object({
      checkpoints: z.array(z.object({
        id: z.string(),
        label: z.string(),
        description: optionalString,
        createdAt: z.number(),
        channel: optionalString,
        sessionKey: optionalString,
        semanticSummary: optionalString,
        tags: z.array(z.string()),
        memoryCount: z.number(),
      })),
      ...checkpointLimits,
    }),
    z.object({ ok: z.literal(true), id: z.string(), memoryCount: z.number(), ...checkpointLimits }),
  ]),
  WakeResult: z.object({
    briefing: z.string(),
    lastCheckpoint: z.object({ label: z.string(), createdAt: z.number() }).nullable(),
    recentMemories: z.array(recallMemory).max(5),
    recentMessages: z.array(recallMessage).max(5),
  }),
  MessagesResult: z.object({
    messages: z.array(recallMessage),
    pagination: z.object({
      limit: z.number(),
      offset: z.number(),
      returned: z.number(),
      hasMore: z.boolean(),
      nextOffset: z.number().nullable(),
    }).optional(),
    channelHint: z.string().optional(),
  }),
  RememberResult: z.union([
    z.object({
      ok: z.literal(true),
      id: z.string(),
      relatedExisting: z.array(z.object({ memoryId: z.string(), title: z.string(), createdAt: z.number() })).optional(),
      deduped: z.literal(true).optional(),
      freshnessWarning: z.unknown().optional(),
      warnings: z.array(z.string()).optional(),
    }),
    z.object({ ok: z.literal(true), skipped: z.literal(true), reason: z.string() }),
  ]),
  CreatedKnowledgeBase: z.object({ knowledgeBaseId: z.string() }),
  KnowledgeBaseList: z.object({ knowledgeBases: z.array(knowledgeBase) }),
  KnowledgeBaseMemories: z.object({
    knowledgeBaseId: z.string(),
    memories: z.array(z.object({
      id: z.string(),
      title: z.string(),
      content: z.string(),
      dedupeKey: z.string().nullable(),
      chunkKind: z.string().nullable(),
      isKbParent: z.boolean().nullable(),
      channel: z.string().nullable(),
      createdAt: z.number(),
    })),
    isDone: z.boolean(),
    continueCursor: z.string(),
  }),
  KnowledgeBaseQueryResult: z.object({
    knowledgeBase,
    memories: z.array(z.object({
      memoryId: z.string(),
      title: z.string(),
      content: z.string(),
      store: memoryStore,
      category: memoryCategory,
      tags: z.array(z.string()),
      createdAt: optionalNumber,
      vectorScore: optionalNumber,
      textMatchScore: optionalNumber,
    })),
    warnings: z.array(z.string()).optional(),
  }),
} satisfies Record<string, z.ZodType>;
