/** Makes the part vectors of one long memory (see memoryParts.ts). Runs only on a local Ollama profile. */
import { v } from "convex/values";
import { internalAction, internalQuery } from "../_generated/server";
import { internal } from "../_generated/api";
import { embedText } from "./embeddings";
import { memoryPartsProfile, PART_DIMENSIONS, splitIntoParts } from "./memoryParts";

/** Convex does not rerun a job that a restart interrupted, so each attempt first queues the next one. */
const RETRY_DELAYS_MS = [4 * 60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
const RECENT_JOBS = 100;
const MAX_WAIT_MS = 30_000;

/** Whether an earlier job is still running. The model does one text at a time, so parallel jobs only delay recalls. */
export const earlierJobRunning = internalQuery({
  args: { memoryId: v.id("crystalMemories") },
  handler: async (ctx, { memoryId }): Promise<boolean> => {
    const running = (await ctx.db.system.query("_scheduled_functions").order("desc").take(RECENT_JOBS))
      .filter((job) => job.state.kind === "inProgress" && /memoryPartEmbedder(?:\.js)?:embedMemoryParts$/.test(job.name));
    const own = running.find((job) => (job.args[0] as { memoryId?: string }).memoryId === memoryId);
    return own !== undefined && running.some((job) => job._creationTime < own._creationTime);
  },
});

export const embedMemoryParts = internalAction({
  args: { memoryId: v.id("crystalMemories"), attempt: v.number(), waits: v.optional(v.number()) },
  handler: async (ctx, { memoryId, attempt, waits = 0 }): Promise<{ written: number }> => {
    if (!memoryPartsProfile()) return { written: 0 };
    const self = internal.crystal.memoryPartEmbedder.embedMemoryParts;
    if (await ctx.runQuery(internal.crystal.memoryPartEmbedder.earlierJobRunning, { memoryId })) {
      await ctx.scheduler.runAfter(Math.min(MAX_WAIT_MS, 2_000 * (waits + 1)), self, { memoryId, attempt, waits: waits + 1 });
      return { written: 0 };
    }
    const source = await ctx.runQuery(internal.crystal.memoryParts.partSource, { memoryId });
    if (!source) return { written: 0 };
    const retry = attempt < RETRY_DELAYS_MS.length
      ? await ctx.scheduler.runAfter(RETRY_DELAYS_MS[attempt], self, { memoryId, attempt: attempt + 1 })
      : null;

    const parts: Array<{ start: number; end: number; embedding: number[] }> = [];
    // One at a time, so a recall that arrives meanwhile waits for one short text at most.
    for (const { start, end, text } of splitIntoParts(source.text)) {
      const vector = await embedText(text, ctx, { userId: source.userId, source: "memoryParts" }, { title: source.title });
      if (!vector) return { written: 0 };
      parts.push({ start, end, embedding: vector.slice(0, PART_DIMENSIONS) });
    }
    const result = await ctx.runMutation(internal.crystal.memoryParts.replaceMemoryParts, {
      memoryId, textHash: source.textHash, parts,
    });
    if (retry) await ctx.scheduler.cancel(retry);
    return result;
  },
});
