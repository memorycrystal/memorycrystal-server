import { agentStampKey, normalizeAgentStamp } from "./agentStamp";
import { statesDistinctFact } from "./distinctFacts";
import { getMemoryProjectId, normalizeProjectId } from "./recallEngine/sourceRole";
import { MAX_TAGS } from "./writeInput";

/**
 * True when both memories belong to the same project, or both to none. A project's memory is not found from elsewhere,
 * and a merge into a memory without a project would show that project's tags to every other one.
 */
export function inSameProject(memory: { metadata?: string }, other: { metadata?: string } | null): boolean {
  return getMemoryProjectId(memory) === getMemoryProjectId(other);
}

/** The tags of two memories together, each once whatever its case, spelled as it was first seen. */
export function unionTags(tags: string[] | undefined, others: string[] | undefined): string[] {
  const byKey = new Map<string, string>();
  for (const tag of [...(tags ?? []), ...(others ?? [])].map((tag) => tag.trim()).filter(Boolean)) {
    if (!byKey.has(tag.toLowerCase())) byKey.set(tag.toLowerCase(), tag);
  }
  return [...byKey.values()];
}

function parsedObject(value: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Metadata keys that the stamp key and the project check compare in a normalised form. A value counts as held when both
 * normalise to the same label; a value that does not normalise (a project named "finance") must be held as it is.
 */
const NORMALISED_KEYS: Record<string, (value: unknown) => string | undefined> = {
  agentId: (value) => normalizeAgentStamp(value)?.toLowerCase(),
  projectId: normalizeProjectId,
};

/** JSON with the keys of every object sorted, so that key order does not count as a difference. */
function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object") {
    return `{${Object.keys(value).sort().map((key) =>
      `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const own = (object: object, key: string) => Object.prototype.hasOwnProperty.call(object, key);

function holdsValue(held: Record<string, unknown>, key: string, value: unknown): boolean {
  if (!own(held, key)) return false;
  const normalise = own(NORMALISED_KEYS, key) ? NORMALISED_KEYS[key] : undefined;
  const label = normalise?.(value);
  if (label && normalise!(held[key]) === label) return true;
  return stableJson(held[key]) === stableJson(value);
}

/**
 * True when `memory` already holds every action trigger and every metadata value of `incoming`, so that taking `memory` in
 * its place loses neither. Metadata that is not a JSON object must be equal as text.
 */
export function holdsDetailsOf(
  memory: { actionTriggers?: string[]; metadata?: string },
  incoming: { actionTriggers?: string[]; metadata?: string },
): boolean {
  const triggers = new Set((memory.actionTriggers ?? []).map((trigger) => trigger.trim()));
  if ((incoming.actionTriggers ?? []).some((trigger) => trigger.trim() && !triggers.has(trigger.trim()))) return false;
  const metadata = incoming.metadata?.trim();
  if (!metadata) return true;
  const existing = memory.metadata?.trim() ?? "";
  if (metadata === existing) return true;
  const wanted = parsedObject(metadata);
  const held = parsedObject(existing);
  return Boolean(wanted && held) && Object.entries(wanted!).every(([key, value]) => holdsValue(held!, key, value));
}

/**
 * First active row in index order (oldest first) whose stamp key equals the
 * write. The equal-key range is read to the end: other stamps are not a bound.
 * userId stays in the index prefix, so another user's row is never a match.
 * The hash ignores the title and upper/lower case, so a row that differs in a
 * way that matters (another person in the title, `-p` and `-P`) is not a match.
 */
export async function findSameStampExactDuplicate(
  ctx: any,
  args: {
    userId: string;
    contentHash: string;
    title?: string;
    content: string;
    channel: string | undefined;
    stampKey: string | null;
    /** The new memory's metadata, on the paths that store a project there. */
    metadata?: string;
    /** The new memory's tags. A row that would hold more than MAX_TAGS with them is passed over: both rows stay. */
    tags?: string[];
    /** The new memory's action triggers and metadata as the caller gave them. A row that lacks any of them is passed over. */
    details?: { actionTriggers?: string[]; metadata?: string };
  },
) {
  const matches = ctx.db
    .query("crystalMemories")
    .withIndex("by_user_content_hash_channel", (q: any) =>
      q
        .eq("userId", args.userId)
        .eq("contentHash", args.contentHash)
        .eq("channel", args.channel)
        .eq("archived", false),
    );
  for await (const doc of matches) {
    if (
      !doc.knowledgeBaseId &&
      agentStampKey(doc.metadata) === args.stampKey &&
      (args.metadata === undefined || inSameProject(doc, { metadata: args.metadata })) &&
      (args.tags === undefined || unionTags(doc.tags, args.tags).length <= Math.max(MAX_TAGS, doc.tags?.length ?? 0)) &&
      (args.details === undefined || holdsDetailsOf(doc, args.details)) &&
      !statesDistinctFact({ title: args.title, text: args.content }, { title: doc.title, text: doc.content })
    ) return doc;
  }
  return null;
}
