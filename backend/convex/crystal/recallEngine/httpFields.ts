import { deriveRepoProjectId, normalizeRepoSlug } from "../projectIdentity";
export { normalizeRepoSlug } from "../projectIdentity";
import { HttpInputError } from "../httpErrors";
import { redactSecrets } from "../redactSecrets";
import { sha256Hex } from "../crypto";
import { CATEGORY_VALUES, STORE_VALUES, tagList } from "../writeInput";
import { clampHttpRecallLimit } from "./limits";
import { RECALL_MODE_PRESETS } from "./presets";
import { normalizeProjectId } from "./sourceRole";

// mcp.ts keeps no copies of these request-field helpers. It imports them for its
// other routes (capture, search-messages, and so on), so recall and those routes
// parse channels, time windows and project context the same way.

export function normalizeChannel(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

// Parse a flexible time input into epoch milliseconds. Accepts a number (ms),
// a numeric string, or an ISO/date string (Date.parse). A plausible seconds-
// precision value is upscaled to ms so agents can pass either. Returns undefined
// when absent or unparseable.
export function parseFlexibleTimeMs(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;
  const toMs = (n: number): number =>
    n > 0 && n < 1e11 ? Math.round(n * 1000) : Math.round(n);
  if (typeof value === "number") return Number.isFinite(value) ? toMs(value) : undefined;
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    return Number.isFinite(n) ? toMs(n) : undefined;
  }
  const day = /^(\d{4})-(\d{2})-(\d{2})(?!\d)/.exec(trimmed);
  if (day && new Date(Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))).getUTCDate() !== Number(day[3])) return undefined;
  const parsed = Date.parse(trimmed);
  return Number.isNaN(parsed) ? undefined : parsed;
}

const WINDOW_FIELDS = {
  sinceMs: ["fromMs", "sinceMs", "from", "after", "since", "startDate"],
  beforeMs: ["toMs", "beforeMs", "to", "before", "until", "endDate"],
} as const;

/** The request's time window. A date that cannot be read is refused: ignoring it would search all of history. */
export function requestTimeWindow(body: any): { sinceMs?: number; beforeMs?: number } {
  const read = (names: readonly string[]) => {
    const name = names.find((candidate) => body?.[candidate] !== undefined && body[candidate] !== null);
    if (!name) return undefined;
    const value = body[name];
    const parsed = parseFlexibleTimeMs(value);
    if (parsed === undefined && !(typeof value === "string" && !value.trim())) {
      throw new HttpInputError(`${name} is not a date. Use a date such as 2026-01-31, a full ISO time, or epoch milliseconds.`);
    }
    return parsed;
  };
  return { sinceMs: read(WINDOW_FIELDS.sinceMs), beforeMs: read(WINDOW_FIELDS.beforeMs) };
}

/** The request's search text, trimmed. Anything but text is refused instead of being searched as "123" or "[object Object]". */
/** About the most text a query can hold and still be embedded whole. */
const MAX_QUERY_LENGTH = 8_000;

export function requestQuery(body: any): string {
  const query = body?.query;
  if (query === undefined || query === null) throw new HttpInputError("query is required");
  if (typeof query !== "string") throw new HttpInputError("query must be text");
  if (!query.trim()) throw new HttpInputError("query is required");
  return query.trim().slice(0, MAX_QUERY_LENGTH);
}

/** What recall did with parts of the request it could not use as sent. Older clients rely on these not being refused. */
export function recallInputWarnings(body: any): string[] {
  const warnings: string[] = [];
  if (body?.query?.trim().length > MAX_QUERY_LENGTH) warnings.push(`query is longer than ${MAX_QUERY_LENGTH} characters; only that much was searched`);
  const checkKinds = (name: string, values: unknown, allowed: readonly string[]) => {
    const listed = tagList(values);
    if (values !== undefined && values !== null && !listed) warnings.push(`${name} is not a list; it was ignored`);
    const unknown = (listed ?? []).filter((value) => !allowed.includes(value));
    if (unknown.length === 0) return;
    const named = unknown.slice(0, 3).map((value) => JSON.stringify(value.slice(0, 60))).join(", ");
    warnings.push(`${name} ${named} matches no memory; use ${allowed.join(", ")}`);
  };
  checkKinds("stores", body?.stores, STORE_VALUES);
  checkKinds("categories", body?.categories, CATEGORY_VALUES);
  if (body?.tags !== undefined && body.tags !== null && !tagList(body.tags)) warnings.push("tags is not a list; it was ignored");
  if (body?.mode !== undefined && body.mode !== null) {
    const modes = Object.keys(RECALL_MODE_PRESETS);
    const mode = String(body.mode).trim();
    if (mode && !modes.includes(mode.toLowerCase())) warnings.push(`mode ${JSON.stringify(mode.slice(0, 60))} does not exist and was ignored; use ${modes.join(", ")}`);
  }
  if (body?.limit !== undefined && body.limit !== null) {
    const used = clampHttpRecallLimit(body.limit);
    if (Number(body.limit) !== used) warnings.push(`limit ${JSON.stringify(String(body.limit).slice(0, 60))} is not a whole number from 1 to 50; used ${used}`);
  }
  return warnings;
}

export function optionalStringList(...values: unknown[]): string[] | undefined {
  const items: string[] = [];
  for (const value of values) {
    const valuesToRead = Array.isArray(value) ? value : [value];
    for (const item of valuesToRead) {
      if (typeof item !== "string") continue;
      const normalized = item.trim();
      if (normalized) items.push(normalized);
    }
  }
  const unique = Array.from(new Set(items));
  return unique.length ? unique : undefined;
}

/**
 * The stored form of a caller's project id. `proj_<hex>` stays as it is; any other name ("website-relaunch") becomes a
 * stable id of that form, so the name scopes reads and writes instead of being dropped.
 */
export async function requestProjectId(value: unknown): Promise<string | undefined> {
  const known = normalizeProjectId(value);
  if (known || typeof value !== "string" || !value.trim()) return known;
  return `proj_${(await sha256Hex(`project:${value.normalize("NFKC").trim().toLowerCase()}`)).slice(0, 24)}`;
}

export async function normalizeProjectContext(projectIdValue: unknown, repoSlugValue: unknown) {
  const explicitProjectId = await requestProjectId(projectIdValue);
  const repoSlug = normalizeRepoSlug(repoSlugValue);
  if (explicitProjectId || !repoSlug) return { projectId: explicitProjectId, repoSlug };
  return { projectId: await deriveRepoProjectId(repoSlug), repoSlug };
}

export function redactScopeForDiagnostics(value: string | undefined): string | undefined {
  if (!value) return undefined;
  let end = 0;
  let codePoints = 0;
  while (end < value.length && codePoints < 512) {
    end += (value.codePointAt(end) ?? 0) > 0xffff ? 2 : 1;
    codePoints++;
  }
  const diagnosticValue = value.slice(0, end);
  if (!/[\\/]/.test(diagnosticValue)) return redactSecrets(diagnosticValue);
  return redactSecrets(diagnosticValue.replace(/([A-Za-z0-9_-]+:)?[^\s:]*[\\/]/g, (_match, prefix = "") => `${prefix}.../`));
}

/** Additive recall message controls; duration is milliseconds, never epoch time. */
export function normalizeRecallMessageFields(body: any) {
  const numeric = (value: unknown, fallback: number) => {
    if (typeof value !== "number" && typeof value !== "string") return fallback;
    if (typeof value === "string" && !value.trim()) return fallback;
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
  };
  const rawLimit = numeric(body?.messageLimit, 3);
  const duration = numeric(body?.excludeRecentMessagesMs, 0);
  return {
    // A negative value is invalid, like NaN or a non-number: it falls back to the default, never to "no messages".
    messageLimit: Number.isFinite(rawLimit) && rawLimit >= 0 ? Math.min(10, Math.trunc(rawLimit)) : 3,
    turnId: normalizeChannel(body?.turnId),
    excludeRecentMessagesMs: Number.isFinite(duration) ? Math.min(86_400_000, Math.max(0, Math.trunc(duration))) : 0,
  };
}

// ILL-1241: opt-in lean recall responses; see capMemoryContent in response.ts.
const MIN_MAX_CONTENT_CHARS = 120;
const MAX_MAX_CONTENT_CHARS = 4_000;

/**
 * The request's `maxContentChars`: a number or numeric string, truncated to an integer and clamped to
 * 120..4,000. Anything else (absent, blank, boolean, not a number) is undefined, which leaves content whole.
 */
export function normalizeMaxContentChars(value: unknown): number | undefined {
  if (typeof value !== "number" && typeof value !== "string") return undefined;
  if (typeof value === "string" && !value.trim()) return undefined;
  const number = Number(value);
  if (!Number.isFinite(number)) return undefined;
  return Math.min(MAX_MAX_CONTENT_CHARS, Math.max(MIN_MAX_CONTENT_CHARS, Math.trunc(number)));
}
