// Checks shared by every route that writes a memory's text.

export type MemoryStore = "sensory" | "episodic" | "semantic" | "procedural" | "prospective";
export type MemoryCategory =
  | "decision" | "lesson" | "person" | "rule" | "event" | "fact" | "goal" | "skill" | "workflow" | "conversation";

export const STORE_VALUES: MemoryStore[] = ["sensory", "episodic", "semantic", "procedural", "prospective"];
export const CATEGORY_VALUES: MemoryCategory[] = [
  "decision", "lesson", "person", "rule", "event", "fact", "goal", "skill", "workflow", "conversation",
];
export const MAX_TITLE_LENGTH = 500;
export const MAX_CONTENT_LENGTH = 50_000;

export const characterCount = (text: string): number => [...text].length;

/** Why the content scanner refused a write, from an error of any shape, or null for another error. */
export function memoryBlockedReason(error: unknown): string | null {
  const message = error instanceof Error ? error.message : String(error);
  return /Memory blocked: [^\n]*?\[[a-z_]+\]/.exec(message)?.[0] ?? null;
}

function textError(name: string, value: unknown, max: number): string | null {
  if (typeof value !== "string") return `${name} must be text`;
  if (!value.trim()) return `${name} must not be empty`;
  return characterCount(value) > max ? `${name} exceeds maximum length of ${max} characters` : null;
}

/** Null when both fields can be stored. A full write needs both; an edit checks only the fields it sends. */
export function memoryTextError(
  body: { title?: unknown; content?: unknown } | null | undefined,
  { partial = false }: { partial?: boolean } = {},
): string | null {
  const missing = (value: unknown) => value === undefined || value === null;
  if (!partial && (missing(body?.title) || missing(body?.content))) return "title and content are required";
  if (!missing(body?.title)) {
    const error = textError("title", body!.title, MAX_TITLE_LENGTH);
    if (error) return error;
  }
  return missing(body?.content) ? null : textError("content", body!.content, MAX_CONTENT_LENGTH);
}

/** One sentence for each store or category the request names that does not exist. */
export function unknownKindErrors(body: { store?: unknown; category?: unknown } | null | undefined): string[] {
  const errors: string[] = [];
  const check = (name: string, value: unknown, allowed: readonly string[]) => {
    if (value === undefined || value === null || allowed.includes(value as string)) return;
    errors.push(`${name} ${JSON.stringify(String(value).slice(0, 60))} is not one of ${allowed.join(", ")}`);
  };
  check("store", body?.store, STORE_VALUES);
  check("category", body?.category, CATEGORY_VALUES);
  return errors;
}

export const MAX_TAGS = 50;
const MAX_TAG_LENGTH = 100;

/** Why the tags cannot be stored as sent, or null. */
export function tagLimitError(value: unknown): string | null {
  const tags = writeTagList(value) ?? [];
  if (tags.length <= MAX_TAGS && tags.every((tag) => characterCount(tag) <= MAX_TAG_LENGTH)) return null;
  return `a memory takes up to ${MAX_TAGS} tags of ${MAX_TAG_LENGTH} characters`;
}

/** The part of the tags that fits. */
export const boundedTags = (tags: string[]): string[] => tags.slice(0, MAX_TAGS).map((tag) => [...tag].slice(0, MAX_TAG_LENGTH).join(""));

/** Tags to store: as tagList, without list entries that are not text, a number or true/false. */
export const writeTagList = (value: unknown): string[] | undefined => (Array.isArray(value) ? value.filter(isTagValue).map(String) : tagList(value));

/** Tags from a list, or from one comma-separated string. Undefined when none were sent. */
export function tagList(value: unknown): string[] | undefined {
  if (Array.isArray(value)) return value.map(String);
  if (typeof value !== "string") return undefined;
  return value.split(",").map((tag) => tag.trim()).filter(Boolean);
}

const isTagValue = (tag: unknown) => typeof tag === "string" || typeof tag === "number" || typeof tag === "boolean";

/** A finite confidence sent as a number or as numeric text, else undefined. */
export function confidenceInput(value: unknown): number | undefined {
  const number = typeof value === "number" || (typeof value === "string" && value.trim()) ? Number(value) : NaN;
  return Number.isFinite(number) ? number : undefined;
}

/** One sentence for each part of the tags or confidence that was not stored. */
export function ignoredInputWarnings(body: { tags?: unknown; confidence?: unknown } | null | undefined): string[] {
  const warnings: string[] = [];
  const dropped = Array.isArray(body?.tags) ? body.tags.filter((tag) => !isTagValue(tag)).length : 0;
  if (dropped) warnings.push(`${dropped} of the tags ${dropped === 1 ? "is" : "are"} not text and ${dropped === 1 ? "was" : "were"} left out`);
  if (body?.confidence !== undefined && body?.confidence !== null && confidenceInput(body.confidence) === undefined) {
    warnings.push(`confidence ${JSON.stringify(body.confidence)?.slice(0, 60) ?? String(body.confidence)} is not a number and was ignored`);
  }
  return warnings;
}
