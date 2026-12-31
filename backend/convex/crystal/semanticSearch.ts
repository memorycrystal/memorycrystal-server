/**
 * The vector lane of a recall. Convex loads the whole module of a function for each call, so it lives in this small
 * module and not in the large `mcp` module, which still exports it under its old name.
 */
import { v } from "convex/values";
import { internal } from "../_generated/api";
import { internalAction } from "../_generated/server";
import { logError } from "./crypto";
import { isCompactRecallEnabled, resolveRecallContent } from "./memoryText";
import { MEMORY_VECTOR_FILTERED_CAP, recallMemoryIds } from "./memoryVectors";
import { projectDerivationValidator } from "./projectIdentity";
import { agentLayerRefillEnabled, agentLayerValidator, inAgentLayer } from "./recallEngine/agentLayer";
import { normalizeChannel, normalizeRepoSlug } from "./recallEngine/httpFields";
import {
  decideMemoryProject,
  isRecallMemoryVisible,
  memoryProjectIdentity,
  queryCrossSessionMemoryIds,
  recallRequestAllowlist,
  unseenIds,
} from "./recallEngine/memoryPolicy";
import { analyzeQuery, hasConflictingIdentifier, scoreQueryMatch, scoringText } from "./recallEngine/queryAnalysis";
import { normalizeProjectId } from "./recallEngine/sourceRole";

// semanticSearch returns every visible hit of its window with three copies of the memory text (content, topicText and the
// full dedupe text) plus its metadata. An action may return 16 MiB, so the rows it returns are budgeted by an upper-bound
// estimate (3 bytes per character) and the lowest-scoring rows beyond the budget are left out.
const VECTOR_RETURN_BYTE_BUDGET = 6 * 1024 * 1024;

export const semanticSearch = internalAction({
  args: {
    userId: v.string(),
    queryEmbedding: v.array(v.float64()),
    query: v.optional(v.string()),
    limit: v.number(),
    channel: v.optional(v.string()),
    sessionKey: v.optional(v.string()),
    scopeToSession: v.optional(v.boolean()),
    vectorDepth: v.optional(v.number()),
    allowFilterRefill: v.optional(v.boolean()),
    includeArchived: v.optional(v.boolean()),
    // recallMemories only (ILL-305). candidateDepth: fetch this many vector
    // hits and return every ranked hit, so the caller's store/category/tag
    // filters see the full pool. includeMemoryStrength: attach the stored
    // strength as memoryStrength, a key ranking never reads. mcpRecall sends
    // neither, so its results are unchanged.
    candidateDepth: v.optional(v.number()),
    includeMemoryStrength: v.optional(v.boolean()),
    projectDerivation: v.optional(projectDerivationValidator),
    agentLayer: v.optional(agentLayerValidator),
    requestProjectId: v.optional(v.string()),
    repoSlug: v.optional(v.string()),
  },
  handler: async (
    ctx,
    {
      userId,
      queryEmbedding,
      query,
      limit,
      channel,
      sessionKey,
      scopeToSession,
      vectorDepth,
      agentLayer,
      allowFilterRefill,
      includeArchived,
      candidateDepth,
      includeMemoryStrength,
      projectDerivation,
      requestProjectId,
      repoSlug,
    },
  ): Promise<
    Array<{
      _id: string;
      title: string;
      content: string;
      metadata?: string;
      store: string;
      category: string;
      tags: string[];
      createdAt: number;
      contentUpdatedAt?: number;
      // ILL-104 — provenance surfaced to the recall payload (mcpRecall -> model).
      source?: string;
      supersededByMemoryId?: string;
      supersedesMemoryId?: string;
      topicText: string;
      dedupeText: string;
      score: number;
      confidence: number;
      strength: number;
      vectorScore: number;
      textMatchScore: number;
      identifierMatchScore: number;
      identifierMatch: boolean;
      requestedPrTicketMatch: boolean;
      decisiveIdentifierMatch: boolean;
      exactPhraseMatch: boolean;
      accessCount: number;
      lastAccessedAt?: number;
      salienceScore?: number;
      channel?: string;
      memoryStrength?: number;
    }>
  > => {
    const effectiveChannel = normalizeChannel(channel);
    const requestedLimit = Math.min(Math.max(limit, 1), 20);
    const defaultVectorDepth = Math.min(Math.max(requestedLimit * 4, 12), 80);
    const effectiveVectorDepth =
      candidateDepth !== undefined
        ? // Never beyond the reach-policy depth when one is given.
          Math.max(1, Math.min(Math.floor(candidateDepth), Math.floor(vectorDepth ?? candidateDepth), 100))
        : Math.max(
            1,
            Math.min(agentLayer ? 100 : defaultVectorDepth, Math.floor(vectorDepth ?? defaultVectorDepth)),
          );
    const projectRequest = {
      projectDerivation,
      projectId: normalizeProjectId(requestProjectId),
      repoSlug: normalizeRepoSlug(repoSlug),
    };
    const allowlist = recallRequestAllowlist();
    const lookedUpCrossSession = new Set<string>();
    const foreignSessionIds = new Set<string>();
    const sessionKeyNormalized = normalizeChannel(sessionKey);
    const compactRecallEnabled = isCompactRecallEnabled();
    const analyzedQuery = analyzeQuery(query ?? "");
    const loadWindow = async (depth: number, expandForFilters: boolean) => {
      const results = await recallMemoryIds(ctx, {
        vector: queryEmbedding,
        limit: depth,
        userId,
        excludeKnowledgeBase: true,
        channel: effectiveChannel,
        ...(agentLayer ? { agentLayer: true } : {}),
        ...(expandForFilters ? { expandForFilters: true } : {}),
        ...(includeArchived ? { includeArchived: true } : {}),
        includeMemory: true,
      });
      // The read that checks each hit's scope also returns its document, so each hit is read once.
      const hydratedDocs = results.flatMap((result) => (result.memory ? [result.memory] : []));
      const docsById = new Map(hydratedDocs.map((doc) => [String(doc._id), doc] as const));
      if (scopeToSession === true && sessionKeyNormalized) {
        const freshIds = unseenIds(
          hydratedDocs.map((doc) => String(doc._id)),
          lookedUpCrossSession,
        );
        if (freshIds.length > 0) {
          const found = await queryCrossSessionMemoryIds(
            (ref, queryArgs) => ctx.runQuery(ref, queryArgs),
            internal.crystal.recall.getCrossSessionMemoryIds,
            { userId, memoryIds: freshIds, sessionKey: sessionKeyNormalized },
          );
          for (const id of found) foreignSessionIds.add(String(id));
        }
      }
      const crossSessionMemoryIds = scopeToSession === true && sessionKeyNormalized ? foreignSessionIds : null;
      let examined = 0;
      let scopeKept = 0;
      let crossProject = 0;
      let agentLayerDrops = 0;
      let returnedBytes = 0;
      const rawCandidates = [];
      for (const hit of results) {
        const doc = docsById.get(String(hit.memoryId));
        if (!doc || (!includeArchived && doc.archived)) continue;
        examined += 1;
        const visibleIfMatched = isRecallMemoryVisible(doc.channel, effectiveChannel, { sameProject: true, allowlist });
        if (!visibleIfMatched) continue;
        const decision = await decideMemoryProject(projectRequest, memoryProjectIdentity(doc));
        if (!decision.include) {
          crossProject += 1;
          continue;
        }
        if (!isRecallMemoryVisible(doc.channel, effectiveChannel, { sameProject: decision.sameProject, allowlist })) continue;
        if (!inAgentLayer(doc, agentLayer)) { agentLayerDrops += 1; continue; }
        scopeKept += 1;
        if (crossSessionMemoryIds && crossSessionMemoryIds.has(String(hit.memoryId))) continue;
        const content = resolveRecallContent(doc, compactRecallEnabled);
        if (!content) continue;
        const scoredText = scoringText(doc);
        if (hasConflictingIdentifier(
          analyzedQuery,
          `${scoredText.title} ${scoredText.fullText} ${scoredText.tags.join(" ")}`,
        )) continue;
        const queryMatch = scoreQueryMatch(analyzedQuery, scoredText.title, scoredText.fullText, scoredText.tags);
        const estimatedBytes = 3 * (content.length + scoredText.fullText.length + (doc.content?.length ?? 0)
          + (doc.title?.length ?? 0) + (doc.metadata?.length ?? 0)) + 2_000;
        if (rawCandidates.length > 0 && returnedBytes + estimatedBytes > VECTOR_RETURN_BYTE_BUDGET) continue;
        returnedBytes += estimatedBytes;
        rawCandidates.push({
          _id: String(hit.memoryId),
          memoryId: String(hit.memoryId),
          title: doc.title,
          content,
          topicText: scoredText.fullText,
          dedupeText: doc.content,
          metadata: doc.metadata,
          store: doc.store,
          category: doc.category,
          tags: doc.tags ?? [],
          strength: doc.strength ?? 0,
          confidence: doc.confidence ?? 0.7,
          accessCount: doc.accessCount ?? 0,
          lastAccessedAt: doc.lastAccessedAt,
          createdAt: doc.createdAt,
          contentUpdatedAt: doc.contentUpdatedAt,
          source: (doc as { source?: string }).source,
          supersededByMemoryId: (doc as { supersededByMemoryId?: string }).supersededByMemoryId,
          supersedesMemoryId: (doc as { supersedesMemoryId?: string }).supersedesMemoryId,
          salienceScore: doc.salienceScore,
          channel: doc.channel,
          sameProject: decision.sameProject,
          vectorScore: hit.score,
          ...(hit.passage ? { passage: hit.passage } : {}),
          textMatchScore: queryMatch.lexicalScore,
          identifierMatchScore: queryMatch.identifierScore,
          identifierMatch: queryMatch.identifierMatch,
          requestedPrTicketMatch: queryMatch.requestedPrTicketMatch,
          decisiveIdentifierMatch: queryMatch.decisiveIdentifierMatch,
          exactPhraseMatch: queryMatch.exactPhraseMatch,
        });
      }
      return { examined, scopeKept, crossProject, agentLayerDrops, rawCandidates };
    };
    const initialWindow = await loadWindow(effectiveVectorDepth, false);
    let chosen = initialWindow;
    let refillFailed = false;
    if (agentLayerRefillEnabled(agentLayer) && allowFilterRefill !== false
      && initialWindow.examined > 0
      && initialWindow.scopeKept * 2 < initialWindow.examined
      && effectiveVectorDepth < MEMORY_VECTOR_FILTERED_CAP) {
      // The 256 retry runs only when RECALL_FILTER_REFILL is on. It is an optional refill: if it fails, the first window
      // (the visible hits already found) stands and the recall reports a recoverable degradation instead of losing the
      // whole vector lane. The refill path runs at most two searches.
      // https://linear.app/illumin8/issue/ILL-554
      try {
        chosen = await loadWindow(MEMORY_VECTOR_FILTERED_CAP, true);
      } catch (error) {
        console.error("[recall] vector refill failed, keeping the first window:", await logError(error, userId));
        refillFailed = true;
      }
    }
    const rawCandidates = chosen.rawCandidates;

    // Vector search is a candidate source only. Preserve every visible result
    // up to the bounded vector window; recallEngine applies its single ranking
    // pass after all candidate lanes have completed.
    const shaped = rawCandidates.map((doc) => ({
      _id: doc._id,
      title: doc.title,
      content: doc.content,
      topicText: doc.topicText,
      // Preserve the full-content dedup key so the presentation-layer
      // recallDedupeKey never collapses distinct memories whose compacted
      // recallText happens to collide.
      dedupeText: doc.dedupeText ?? doc.content,
      metadata: doc.metadata,
      store: doc.store,
      category: doc.category,
      tags: doc.tags ?? [],
      createdAt: doc.createdAt ?? Date.now(),
      contentUpdatedAt: doc.contentUpdatedAt,
      // ILL-104 — surface provenance on the semantic (vector) production path.
      source: doc.source,
      supersededByMemoryId: doc.supersededByMemoryId,
      supersedesMemoryId: doc.supersedesMemoryId,
      score: doc.vectorScore,
      vectorScore: doc.vectorScore,
      textMatchScore: doc.textMatchScore,
      identifierMatchScore: doc.identifierMatchScore,
      identifierMatch: doc.identifierMatch,
      requestedPrTicketMatch: doc.requestedPrTicketMatch,
      decisiveIdentifierMatch: doc.decisiveIdentifierMatch,
      exactPhraseMatch: doc.exactPhraseMatch,
      accessCount: doc.accessCount,
      lastAccessedAt: doc.lastAccessedAt,
      salienceScore: doc.salienceScore,
      channel: doc.channel,
      confidence: doc.confidence ?? 0.7,
      strength: doc.strength ?? 0,
      ...(doc.sameProject ? { sameProject: true } : {}),
      ...(doc.passage ? { passage: doc.passage } : {}),
      ...(includeMemoryStrength ? { memoryStrength: doc.strength } : {}),
    }));
    const report: { crossProjectDrops?: number; agentLayerDrops?: number; refillFailed?: true } = {};
    if (agentLayer && chosen.agentLayerDrops > 0) report.agentLayerDrops = chosen.agentLayerDrops;
    if (chosen.crossProject > 0) report.crossProjectDrops = chosen.crossProject;
    if (refillFailed) report.refillFailed = true;
    if (report.crossProjectDrops !== undefined || report.agentLayerDrops !== undefined || report.refillFailed) {
      if (shaped.length === 0) return [{ _filterDropReport: true, ...report }] as any;
      Object.assign(shaped[0] as any, report);
    }
    return shaped;
  },
});
