import { internal } from "../_generated/api";
import type { ActionCtx } from "../_generated/server";
import { sha256Hex } from "./crypto";
import { isOrdinaryApiKeyRecord, rateLimitHeaders } from "./httpAuth";

export const TRANSFER_FORMAT = "memorycrystal-account-export";
export const TRANSFER_VERSION = 1;
export const EXPORT_KINDS = ["knowledgeBases", "memories", "messages", "files", "links"] as const;
export const IMPORT_KINDS = ["knowledgeBases", "memories", "messages", "links"] as const;
export type ExportKind = (typeof EXPORT_KINDS)[number];
export type ImportKind = (typeof IMPORT_KINDS)[number];
export const MAX_BATCH_ITEMS = 200;
export const MAX_FILE_REQUEST_BYTES = 20_000_000;
export const MAX_FILE_META_BYTES = 2_000_000;

const STORES = ["sensory", "episodic", "semantic", "procedural", "prospective"] as const;
const CATEGORIES = ["decision", "lesson", "person", "rule", "event", "fact", "goal", "skill", "workflow", "conversation"] as const;
const SOURCES = ["conversation", "cron", "observation", "inference", "external"] as const;
const ROLES = ["user", "assistant", "system"] as const;
const ASSET_KINDS = ["image", "audio", "video", "pdf", "text"] as const;
const MODALITIES = ["image", "audio", "video", "pdf", "document", "other"] as const;
const ASSET_STATUSES = ["uploaded", "queued", "processing", "ready", "failed", "skipped"] as const;
const ASSET_SOURCES = ["conversation", "mcp", "dashboard", "external", "inference"] as const;
const RELATIONSHIPS = ["supports", "contradicts", "derives_from", "co_occurred", "generalizes", "precedes"] as const;
const REF = /^[A-Za-z0-9_:;.-]{1,300}$/;
const SHA256 = /^[a-f0-9]{64}$/;
const MIME = /^[a-z0-9][a-z0-9.+-]{0,99}\/[a-z0-9][a-z0-9.+-]{0,99}$/;
const LATEST_DATE_SLACK_MS = 24 * 60 * 60 * 1000;

export class ItemError extends Error {}

type Raw = Record<string, unknown>;

export type Cleaned<T> = { value: T; ignored: string[] };

function reader(raw: unknown, known: readonly string[]) {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) throw new ItemError("not an object");
  const item = raw as Raw;
  const ignored = Object.keys(item).filter((key) => !known.includes(key));
  const fail = (field: string, rule: string): never => {
    throw new ItemError(`${field} ${rule}`);
  };
  const present = (field: string) => item[field] !== undefined && item[field] !== null;
  const text = (field: string, max: number, { required = false, empty = false } = {}): string | undefined => {
    if (!present(field)) return required ? fail(field, "is required") : undefined;
    const value = item[field];
    if (typeof value !== "string") return fail(field, "must be text");
    if (!empty && !value.trim()) return required ? fail(field, "must not be empty") : undefined;
    if ([...value].length > max) return fail(field, `is longer than ${max} characters`);
    return value;
  };
  const oneOf = <T extends string>(field: string, values: readonly T[], fallback?: T): T => {
    if (!present(field)) return fallback ?? fail(field, "is required");
    const value = item[field];
    if (typeof value !== "string" || !values.includes(value as T)) return fail(field, `must be one of ${values.join(", ")}`);
    return value as T;
  };
  const optionalOneOf = <T extends string>(field: string, values: readonly T[]): T | undefined =>
    present(field) ? oneOf(field, values) : undefined;
  const number = (field: string, min: number, max: number, { required = false, integer = false } = {}): number | undefined => {
    if (!present(field)) return required ? fail(field, "is required") : undefined;
    const value = item[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) return fail(field, `must be a number from ${min} to ${max}`);
    if (integer && !Number.isInteger(value)) return fail(field, "must be a whole number");
    return value;
  };
  const date = (field: string, required = false): number | undefined =>
    number(field, 0, Date.now() + LATEST_DATE_SLACK_MS, { required, integer: false });
  const bool = (field: string, fallback?: boolean): boolean => {
    if (!present(field)) return fallback ?? fail(field, "is required");
    if (typeof item[field] !== "boolean") return fail(field, "must be true or false");
    return item[field] as boolean;
  };
  const list = (field: string, maxItems: number, maxLength: number): string[] | undefined => {
    if (!present(field)) return undefined;
    const value = item[field];
    if (!Array.isArray(value) || value.length > maxItems) return fail(field, `must be a list of at most ${maxItems} texts`);
    return value.map((entry) => {
      if (typeof entry !== "string" || [...entry].length > maxLength) fail(field, `must hold texts of at most ${maxLength} characters`);
      return entry as string;
    });
  };
  const ref = (field: string, required = true): string | undefined => {
    if (!present(field)) return required ? fail(field, "is required") : undefined;
    const value = item[field];
    if (typeof value !== "string" || !REF.test(value)) return fail(field, "must be 1 to 300 letters, digits or _ : ; . -");
    return value;
  };
  const refs = (field: string, max: number): string[] | undefined => {
    if (!present(field)) return undefined;
    const value = item[field];
    if (!Array.isArray(value) || value.length > max || value.some((entry) => typeof entry !== "string" || !REF.test(entry))) {
      return fail(field, `must be a list of at most ${max} references`);
    }
    return value as string[];
  };
  return { item, ignored, present, text, oneOf, optionalOneOf, number, date, bool, list, ref, refs, fail };
}

function compact<T extends Record<string, unknown>>(value: T): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

const KB_FIELDS = ["type", "ref", "name", "description", "agentIds", "agentPriorities", "scope", "sourceType", "sourceRole", "isActive",
  "peerScopePolicy", "createdAt", "updatedAt", "memoryCount"] as const;

export function cleanKnowledgeBase(raw: unknown) {
  const r = reader(raw, KB_FIELDS);
  let agentPriorities: Record<string, number> | undefined;
  if (r.present("agentPriorities")) {
    const value = r.item.agentPriorities;
    if (typeof value !== "object" || Array.isArray(value) || Object.keys(value as Raw).length > 100) r.fail("agentPriorities", "must map agent names to numbers");
    agentPriorities = {};
    for (const [agent, weight] of Object.entries(value as Raw)) {
      if ([...agent].length > 200 || typeof weight !== "number" || !Number.isFinite(weight) || weight < 0.05 || weight > 1) {
        r.fail("agentPriorities", "must map agent names to numbers from 0.05 to 1");
      }
      agentPriorities[agent] = weight as number;
    }
  }
  const createdAt = r.date("createdAt", true)!;
  return {
    ignored: r.ignored,
    value: compact({
      ref: r.ref("ref")!,
      name: r.text("name", 200, { required: true })!,
      description: r.text("description", 5_000),
      agentIds: r.list("agentIds", 100, 200),
      agentPriorities,
      scope: r.text("scope", 500),
      sourceType: r.text("sourceType", 200),
      sourceRole: r.text("sourceRole", 200),
      isActive: r.bool("isActive", true),
      peerScopePolicy: r.optionalOneOf("peerScopePolicy", ["strict", "permissive"] as const),
      createdAt,
      updatedAt: r.date("updatedAt") ?? createdAt,
    }),
  };
}

const MEMORY_FIELDS = ["type", "ref", "title", "content", "store", "category", "tags", "channel", "source", "strength", "confidence",
  "valence", "arousal", "accessCount", "createdAt", "contentUpdatedAt", "lastAccessedAt", "lastRecalledAt", "status", "archived",
  "archivedAt", "archiveReason", "supersedes", "supersededBy", "supersededAt", "knowledgeBase", "scope", "dedupeKey", "metadata",
  "summary", "recallText", "chunkKind", "actionTriggers", "isKbParent", "salienceScore", "promotedFrom", "sourceMessages"] as const;

export function cleanMemory(raw: unknown) {
  const r = reader(raw, MEMORY_FIELDS);
  const createdAt = r.date("createdAt", true)!;
  const archived = r.bool("archived", false);
  return {
    ignored: r.ignored,
    value: compact({
      ref: r.ref("ref")!,
      title: r.text("title", 2_000, { required: true })!,
      content: r.text("content", 200_000, { required: true })!,
      store: r.oneOf("store", STORES),
      category: r.oneOf("category", CATEGORIES),
      tags: r.list("tags", 100, 200) ?? [],
      channel: r.text("channel", 512),
      source: r.oneOf("source", SOURCES, "external"),
      strength: r.number("strength", -10, 10) ?? 0.8,
      confidence: r.number("confidence", -10, 10) ?? 0.9,
      valence: r.number("valence", -10, 10) ?? 0,
      arousal: r.number("arousal", -10, 10) ?? 0.3,
      accessCount: r.number("accessCount", 0, 1e9, { integer: true }) ?? 0,
      createdAt,
      contentUpdatedAt: r.date("contentUpdatedAt"),
      lastAccessedAt: r.date("lastAccessedAt") ?? createdAt,
      lastRecalledAt: r.date("lastRecalledAt"),
      archived,
      archivedAt: archived ? r.date("archivedAt") : undefined,
      archiveReason: archived ? r.optionalOneOf("archiveReason", ["stale_unrecalled_90d"] as const) : undefined,
      supersededAt: r.date("supersededAt"),
      knowledgeBase: r.ref("knowledgeBase", false),
      scope: r.text("scope", 500),
      dedupeKey: r.text("dedupeKey", 500),
      metadata: r.text("metadata", 20_000),
      summary: r.text("summary", 20_000),
      recallText: r.text("recallText", 20_000),
      chunkKind: r.text("chunkKind", 50),
      actionTriggers: r.list("actionTriggers", 50, 200),
      isKbParent: r.present("isKbParent") ? r.bool("isKbParent") : undefined,
      salienceScore: r.number("salienceScore", -1e6, 1e6),
      sourceMessages: r.refs("sourceMessages", 1_000),
    }),
  };
}

const MESSAGE_FIELDS = ["type", "ref", "role", "content", "channel", "sessionKey", "turnId", "turnMessageIndex", "timestamp", "metadata"] as const;

export function cleanMessage(raw: unknown) {
  const r = reader(raw, MESSAGE_FIELDS);
  return {
    ignored: r.ignored,
    value: compact({
      ref: r.ref("ref")!,
      role: r.oneOf("role", ROLES),
      content: r.text("content", 64_000, { required: true })!,
      channel: r.text("channel", 512),
      sessionKey: r.text("sessionKey", 512),
      turnId: r.text("turnId", 512),
      turnMessageIndex: r.number("turnMessageIndex", 0, 1e6, { integer: true }),
      timestamp: r.date("timestamp", true)!,
      metadata: r.text("metadata", 20_000),
    }),
  };
}

const FILE_FIELDS = ["type", "ref", "kind", "modality", "mimeType", "extension", "name", "bytes", "sha256", "title", "status", "source",
  "channel", "sessionKey", "tags", "peerScope", "extractedText", "transcript", "summary", "entities", "createdAt", "updatedAt",
  "memories", "derivedMemories", "knowledgeBases", "chunks"] as const;

export function safeFileName(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const last = value.split(/[\\/]/).pop() ?? "";
  const cleaned = last.replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, "").replace(/^[.\s]+|[.\s]+$/g, "");
  const bounded = [...cleaned].slice(0, 255).join("");
  return bounded && bounded !== "." && bounded !== ".." ? bounded : undefined;
}

export function cleanFileMeta(raw: unknown) {
  const r = reader(raw, FILE_FIELDS);
  const mimeType = r.text("mimeType", 201, { required: true })!.trim().toLowerCase();
  if (!MIME.test(mimeType)) r.fail("mimeType", "is not a media type");
  const sha256 = r.text("sha256", 64, { required: true })!.toLowerCase();
  if (!SHA256.test(sha256)) r.fail("sha256", "must be 64 hex characters");
  const extension = r.text("extension", 20)?.replace(/^\.+/, "").toLowerCase();
  if (extension !== undefined && !/^[a-z0-9]{1,10}$/.test(extension)) r.fail("extension", "must be 1 to 10 letters or digits");
  const createdAt = r.date("createdAt", true)!;
  return {
    ignored: r.ignored,
    value: compact({
      ref: r.ref("ref")!,
      kind: r.oneOf("kind", ASSET_KINDS),
      modality: r.optionalOneOf("modality", MODALITIES),
      mimeType,
      extension,
      name: safeFileName(r.text("name", 1_000)),
      bytes: r.number("bytes", 1, MAX_FILE_REQUEST_BYTES, { required: true, integer: true })!,
      sha256,
      title: r.text("title", 2_000),
      status: r.oneOf("status", ASSET_STATUSES, "uploaded"),
      source: r.optionalOneOf("source", ASSET_SOURCES),
      channel: r.text("channel", 512),
      sessionKey: r.text("sessionKey", 512),
      tags: r.list("tags", 100, 200),
      peerScope: r.text("peerScope", 512),
      extractedText: r.text("extractedText", 400_000),
      transcript: r.text("transcript", 400_000),
      summary: r.text("summary", 20_000),
      entities: r.list("entities", 200, 200),
      createdAt,
      updatedAt: r.date("updatedAt"),
      memories: r.refs("memories", 100),
      derivedMemories: r.refs("derivedMemories", 100),
      knowledgeBases: r.refs("knowledgeBases", 100),
    }),
  };
}

const LINK_FIELDS = ["type", "ref", "kind", "from", "to", "relationshipType", "weight", "createdAt", "updatedAt"] as const;

export function cleanLink(raw: unknown) {
  const r = reader(raw, LINK_FIELDS);
  const kind = r.oneOf("kind", ["association", "supersedes", "supersededBy", "promotedFrom"] as const);
  const base = { ref: r.ref("ref")!, kind, from: r.ref("from")!, to: r.ref("to")! };
  if (base.from === base.to) r.fail("to", "must name another memory");
  if (kind !== "association") return { ignored: r.ignored, value: base };
  const createdAt = r.date("createdAt", true)!;
  return {
    ignored: r.ignored,
    value: {
      ...base,
      relationshipType: r.oneOf("relationshipType", RELATIONSHIPS),
      weight: r.number("weight", -1e6, 1e6, { required: true })!,
      createdAt,
      updatedAt: r.date("updatedAt") ?? createdAt,
    },
  };
}

export type CleanKnowledgeBase = ReturnType<typeof cleanKnowledgeBase>["value"];
export type CleanMemory = ReturnType<typeof cleanMemory>["value"];
export type CleanMessage = ReturnType<typeof cleanMessage>["value"];
export type CleanFileMeta = ReturnType<typeof cleanFileMeta>["value"];
export type CleanLink = ReturnType<typeof cleanLink>["value"];

export const CLEANERS = {
  knowledgeBases: cleanKnowledgeBase,
  memories: cleanMemory,
  messages: cleanMessage,
  links: cleanLink,
} as const;

export function json(data: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

export type TransferCaller = { userId: string; keyHash: string };

export async function authorizeTransfer(ctx: Pick<ActionCtx, "runQuery" | "runMutation">, request: Request): Promise<TransferCaller | Response> {
  const match = /^Bearer +(\S+)$/i.exec(request.headers.get("authorization") ?? "");
  if (!match) return json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
  const keyHash = await sha256Hex(match[1]);
  const record = await ctx.runQuery(internal.crystal.mcp.getApiKeyRecord, { keyHash });
  if (!record || !record.active || typeof record.userId !== "string" || (record.expiresAt && record.expiresAt < Date.now())) {
    return json({ error: "Unauthorized" }, 401, { "www-authenticate": "Bearer" });
  }
  if (!isOrdinaryApiKeyRecord(record)) {
    return json({ error: "Unauthorized" }, 401);
  }
  const rate = await ctx.runMutation(internal.crystal.mcp.checkAndIncrementRateLimit, { key: `account-transfer:${keyHash}` });
  if (!rate.allowed) return json({ error: "Rate limit exceeded." }, 429, rateLimitHeaders(rate));
  return { userId: record.userId, keyHash };
}
