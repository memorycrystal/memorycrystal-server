import { agentStampKey } from "./agentStamp";
import { statesDistinctFact } from "./distinctFacts";
import { getMemoryProjectId } from "./recallEngine/sourceRole";
import { MAX_TAGS } from "./writeInput";

/**
 * True when both memories belong to the same project, or both to none. A project's memory is not found from elsewhere,
 * and a merge into a memory without a project would show that project's tags to every other one.
 */
export function inSameProject(memory: { metadata?: string }, other: { metadata?: string } | null): boolean {
  return getMemoryProjectId(memory) === getMemoryProjectId(other);
}

/** The tags of two memories together. */
export function unionTags(tags: string[] | undefined, others: string[] | undefined): string[] {
  return [...new Set([...(tags ?? []), ...(others ?? [])].map((tag) => tag.trim().toLowerCase()).filter(Boolean))];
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
      !statesDistinctFact({ title: args.title, text: args.content }, { title: doc.title, text: doc.content })
    ) return doc;
  }
  return null;
}
