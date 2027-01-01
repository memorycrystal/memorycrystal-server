/** Makes the part vectors of memories (see memoryParts.ts). Runs only on a local Ollama profile. */
import { v } from "convex/values";
import { internalAction, internalMutation, internalQuery, type ActionCtx } from "../_generated/server";
import { internal } from "../_generated/api";
import type { Id } from "../_generated/dataModel";
import { embedText } from "./embeddings";
import { producedVectorModel } from "./localEmbeddings";
import { memoryPartsProfile, PART_DIMENSIONS } from "./memoryParts";

/** Convex does not rerun a job that a restart interrupted, so each attempt first queues the next one. */
const RETRY_DELAYS_MS = [4 * 60 * 1000, 10 * 60 * 1000, 60 * 60 * 1000, 6 * 60 * 60 * 1000];
const RECENT_JOBS = 200;
/** A job that finds another one running comes back after this long, unless the running one has taken over its work. */
const WAIT_MS = 20_000;
/** An action may run for ten minutes. After this long a new job does the rest. */
const RUN_MS = 4 * 60 * 1000;
/** After each text the job rests this many times as long as the model worked, so recalls and saves stay fast meanwhile. */
const REST = 3;

type Job = { memoryIds: Id<"crystalMemories">[]; attempt: number };
const jobArgs = { memoryIds: v.array(v.id("crystalMemories")), attempt: v.number() };

/** Whether an earlier job runs, and the first jobs of memories that have not started. A query, so saves never conflict. */
export const listPartJobs = internalQuery({
  args: jobArgs,
  handler: async (ctx, own): Promise<{ busy: boolean; waiting: Id<"_scheduled_functions">[] }> => {
    const jobs = (await ctx.db.system.query("_scheduled_functions").order("desc").take(RECENT_JOBS))
      .filter((job) => /memoryPartEmbedder(?:\.js)?:embedMemoryParts$/.test(job.name))
      .reverse();
    const running = jobs.find((job) => job.state.kind === "inProgress");
    return {
      busy: running !== undefined && JSON.stringify((running.args[0] as Job).memoryIds) !== JSON.stringify(own.memoryIds),
      waiting: jobs.filter((job) => job.state.kind === "pending" && (job.args[0] as Job).attempt === 0).map((job) => job._id),
    };
  },
});

/**
 * Takes over the work of the jobs that wait, so a burst of saves costs one job. The retry job that it queues holds the
 * same work, in case this one is interrupted.
 */
export const claimPartJobs = internalMutation({
  args: { ...jobArgs, waiting: v.array(v.id("_scheduled_functions")) },
  handler: async (ctx, { attempt, waiting, ...own }): Promise<{ memoryIds: Job["memoryIds"]; retryId: Id<"_scheduled_functions"> | null }> => {
    const work = new Set(own.memoryIds);
    for (const jobId of waiting) {
      const job = await ctx.db.system.get(jobId);
      if (job?.state.kind !== "pending") continue;
      for (const memoryId of (job.args[0] as Job).memoryIds) work.add(memoryId);
      await ctx.scheduler.cancel(jobId);
    }
    const memoryIds = [...work];
    const delay = RETRY_DELAYS_MS[attempt];
    const retryId = delay === undefined
      ? null
      : await ctx.scheduler.runAfter(delay, internal.crystal.memoryPartEmbedder.embedMemoryParts, { memoryIds, attempt: attempt + 1 });
    return { memoryIds, retryId };
  },
});

/** Makes and stores the parts of one memory. False when the model or its budget said no. */
async function writeParts(ctx: ActionCtx, memoryId: Id<"crystalMemories">): Promise<boolean> {
  const source = await ctx.runQuery(internal.crystal.memoryParts.partSource, { memoryId });
  if (!source) return true;
  const parts: Array<{ start: number; end: number; embedding: number[] }> = [];
  // One at a time with a rest, so a recall that arrives meanwhile waits for one short text at most.
  for (const { start, end, text } of source.parts) {
    const started = Date.now();
    const vector = await embedText(text, ctx, { userId: source.userId, source: "memoryParts" }, { title: source.title });
    if (!vector) return false;
    parts.push({ start, end, embedding: vector.slice(0, PART_DIMENSIONS) });
    const rest = (Date.now() - started) * REST;
    if (rest > 0) await new Promise((resolve) => setTimeout(resolve, rest));
  }
  await ctx.runMutation(internal.crystal.memoryParts.replaceMemoryParts, { memoryId, textHash: source.textHash, parts, model: producedVectorModel() });
  return true;
}

export const embedMemoryParts = internalAction({
  args: jobArgs,
  handler: async (ctx, own): Promise<null> => {
    if (!memoryPartsProfile()) return null;
    const until = Date.now() + RUN_MS;
    const self = internal.crystal.memoryPartEmbedder;
    const { busy, waiting } = await ctx.runQuery(self.listPartJobs, own);
    if (busy) {
      // The model reads one text at a time, so parallel jobs would only delay recalls.
      await ctx.scheduler.runAfter(WAIT_MS, self.embedMemoryParts, own);
      return null;
    }
    const claimed = await ctx.runMutation(self.claimPartJobs, { ...own, waiting });
    for (const [index, memoryId] of claimed.memoryIds.entries()) {
      if (Date.now() >= until) {
        await ctx.scheduler.runAfter(0, self.embedMemoryParts, { memoryIds: claimed.memoryIds.slice(index), attempt: 0 });
        break;
      }
      if (!(await writeParts(ctx, memoryId))) return null;
    }
    if (claimed.retryId) await ctx.scheduler.cancel(claimed.retryId);
    return null;
  },
});
