import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc } from "../_generated/dataModel";
import { httpAction, internalQuery, type QueryCtx } from "../_generated/server";
import { EXPORT_KINDS, TRANSFER_FORMAT, TRANSFER_VERSION, authorizeTransfer, json, type ExportKind } from "./accountTransfer.helper";
import { sha256Hex } from "./crypto";
import { getDashboardTotals, nonKbActiveFromTotals } from "./dashboardTotals";
import { resolveUserTierFromDb } from "./userProfiles";
import { TIER_LIMITS } from "../../shared/tierLimits";

const PAGE_LIMITS: Record<ExportKind, { fallback: number; max: number }> = {
  knowledgeBases: { fallback: 100, max: 200 },
  memories: { fallback: 100, max: 200 },
  messages: { fallback: 200, max: 500 },
  files: { fallback: 20, max: 50 },
  links: { fallback: 100, max: 200 },
};

async function originOf(ctx: QueryCtx, userId: string, id: string | undefined): Promise<string | undefined> {
  if (id === undefined) return undefined;
  const row = await ctx.db
    .query("crystalAccountImports")
    .withIndex("by_user_target", (q) => q.eq("userId", userId).eq("targetId", id))
    .first();
  return row?.originRef ?? id;
}

type Linked = "crystalMemories" | "crystalMessages" | "knowledgeBases";

async function liveOriginOf(ctx: QueryCtx, userId: string, table: Linked, id: string | undefined): Promise<string | undefined> {
  const normalized = id === undefined ? null : ctx.db.normalizeId(table, id);
  const row = normalized ? await ctx.db.get(normalized) : null;
  return row?.userId === userId ? originOf(ctx, userId, id) : undefined;
}

async function origins(ctx: QueryCtx, userId: string, table: Linked, ids: string[] | undefined): Promise<string[] | undefined> {
  if (!ids?.length) return undefined;
  const refs = (await Promise.all(ids.map((id) => liveOriginOf(ctx, userId, table, id)))).filter((ref) => ref !== undefined);
  return refs.length ? refs : undefined;
}

function memoryStatus(memory: Doc<"crystalMemories">): "active" | "archived" | "superseded" {
  if (memory.supersededByMemoryId || memory.supersededAt) return "superseded";
  return memory.archived ? "archived" : "active";
}

async function shapeMemory(ctx: QueryCtx, userId: string, memory: Doc<"crystalMemories">) {
  return {
    ref: (await originOf(ctx, userId, String(memory._id)))!,
    title: memory.title,
    content: memory.content,
    store: memory.store,
    category: memory.category,
    tags: memory.tags ?? [],
    channel: memory.channel,
    source: memory.source,
    strength: memory.strength,
    confidence: memory.confidence,
    valence: memory.valence,
    arousal: memory.arousal,
    accessCount: memory.accessCount,
    createdAt: memory.createdAt,
    contentUpdatedAt: memory.contentUpdatedAt,
    lastAccessedAt: memory.lastAccessedAt,
    lastRecalledAt: memory.lastRecalledAt,
    status: memoryStatus(memory),
    archived: memory.archived,
    archivedAt: memory.archivedAt,
    archiveReason: memory.archiveReason,
    supersedes: await liveOriginOf(ctx, userId, "crystalMemories", memory.supersedesMemoryId),
    supersededBy: await liveOriginOf(ctx, userId, "crystalMemories", memory.supersededByMemoryId),
    supersededAt: memory.supersededAt,
    promotedFrom: await liveOriginOf(ctx, userId, "crystalMemories", memory.promotedFrom),
    knowledgeBase: await liveOriginOf(ctx, userId, "knowledgeBases", memory.knowledgeBaseId),
    scope: memory.scope,
    dedupeKey: memory.dedupeKey,
    metadata: memory.metadata,
    summary: memory.summary,
    recallText: memory.recallText,
    chunkKind: memory.chunkKind,
    actionTriggers: memory.actionTriggers,
    isKbParent: memory.isKbParent,
    salienceScore: memory.salienceScore,
    sourceMessages: await origins(ctx, userId, "crystalMessages", memory.sourceMessageIds?.map(String)),
  };
}

async function shapeKnowledgeBase(ctx: QueryCtx, userId: string, base: Doc<"knowledgeBases">) {
  return {
    ref: (await originOf(ctx, userId, String(base._id)))!,
    name: base.name,
    description: base.description,
    agentIds: base.agentIds,
    agentPriorities: base.agentPriorities,
    scope: base.scope,
    sourceType: base.sourceType,
    sourceRole: base.sourceRole,
    isActive: base.isActive,
    peerScopePolicy: base.peerScopePolicy,
    createdAt: base.createdAt,
    updatedAt: base.updatedAt,
    memoryCount: base.memoryCount,
  };
}

async function shapeMessage(ctx: QueryCtx, userId: string, message: Doc<"crystalMessages">) {
  return {
    ref: (await originOf(ctx, userId, String(message._id)))!,
    role: message.role,
    content: message.content,
    channel: message.channel,
    sessionKey: message.sessionKey,
    turnId: message.turnId,
    turnMessageIndex: message.turnMessageIndex,
    timestamp: message.timestamp,
    metadata: message.metadata,
  };
}

async function shapeFile(ctx: QueryCtx, userId: string, asset: Doc<"crystalAssets">) {
  const knowledgeBaseIds = asset.knowledgeBaseIds?.map(String);
  const knowledgeBases = (await origins(ctx, userId, "knowledgeBases", knowledgeBaseIds))
    ?? (knowledgeBaseIds?.length ? await Promise.all(knowledgeBaseIds.map(async (id) => (await originOf(ctx, userId, id))!)) : undefined);
  const status = asset.status ?? (asset.embedded ? "ready" : "uploaded");
  return {
    ref: (await originOf(ctx, userId, String(asset._id)))!,
    kind: asset.kind,
    modality: asset.modality,
    mimeType: asset.mimeType,
    extension: asset.extension,
    name: asset.safeDisplayName,
    bytes: asset.bytes,
    sha256: asset.checksum,
    title: asset.title,
    status,
    source: asset.source,
    channel: asset.channel,
    sessionKey: asset.sessionKey,
    tags: asset.tags,
    peerScope: asset.peerScope,
    extractedText: asset.extractedText,
    transcript: asset.transcript,
    summary: asset.summary,
    entities: asset.entities,
    createdAt: asset.createdAt,
    updatedAt: asset.updatedAt,
    memories: await origins(ctx, userId, "crystalMemories", asset.sourceMemoryIds?.map(String) ?? (asset.sourceMemoryId ? [String(asset.sourceMemoryId)] : undefined)),
    derivedMemories: await origins(ctx, userId, "crystalMemories", asset.derivedMemoryIds?.map(String)),
    knowledgeBases,
    download: {
      id: String(asset._id),
      storageProvider: asset.storageProvider ?? "convex",
      channel: asset.channel,
      peerScope: asset.peerScope,
      knowledgeBaseIds: asset.knowledgeBaseIds?.map(String),
    },
  };
}

const LEGACY = "legacy:";

async function shapeLink(ctx: QueryCtx, userId: string, link: Doc<"crystalAssociations">) {
  const from = await liveOriginOf(ctx, userId, "crystalMemories", String(link.fromMemoryId));
  const to = await liveOriginOf(ctx, userId, "crystalMemories", String(link.toMemoryId));
  if (from === undefined || to === undefined) return null;
  return {
    ref: (await originOf(ctx, userId, String(link._id)))!,
    kind: "association" as const,
    from,
    to,
    relationshipType: link.relationshipType,
    weight: link.weight,
    createdAt: link.createdAt,
    updatedAt: link.updatedAt,
  };
}

type Position = [number, number] | null;

function readLegacyCursor(raw: string): { m: Position; a: Position; id: string | null } {
  const position = (value: unknown): Position => {
    if (value === undefined) return null;
    if (Array.isArray(value) && value.length === 2 && Number.isFinite(value[0]) && value[0] >= 0 && Number.isInteger(value[1]) && value[1] >= 1 && value[1] <= 10_000) {
      return value as [number, number];
    }
    throw new Error("Invalid cursor");
  };
  let value: any = {};
  try {
    if (raw) value = JSON.parse(raw);
  } catch {
    throw new Error("Invalid cursor");
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("Invalid cursor");
  if (value.id !== undefined && typeof value.id !== "string") throw new Error("Invalid cursor");
  return { m: position(value.m), a: position(value.a), id: value.id ?? null };
}

const after = (position: Position, row: { _creationTime: number }): Position =>
  position && position[0] === row._creationTime ? [position[0], position[1] + 1] : [row._creationTime, 1];

function fromPosition<T extends { _creationTime: number }>(rows: T[], position: Position): T[] {
  let skip = position?.[1] ?? 0;
  return rows.filter((row) => !(position && row._creationTime === position[0] && skip-- > 0));
}

async function ownerlessLinks(ctx: QueryCtx, userId: string, raw: string, limit: number) {
  let { m, a, id } = readLegacyCursor(raw);
  const items = [];
  let linkRoom = limit;
  for (let memoriesRead = 0; linkRoom > 0 && memoriesRead < limit; memoriesRead += 1) {
    const memories = await ctx.db.query("crystalMemories")
      .withIndex("by_purge_user", (q) => (m ? q.eq("userId", userId).gte("_creationTime", m[0]) : q.eq("userId", userId)))
      .take((m?.[1] ?? 0) + 1);
    const memory = fromPosition(memories, m)[0];
    if (!memory) return { items, cursor: "", isDone: true };
    if (String(memory._id) !== id) a = null;
    const links = fromPosition(await ctx.db.query("crystalAssociations")
      .withIndex("by_purge_from", (q) => (a ? q.eq("fromMemoryId", memory._id).gte("_creationTime", a[0]) : q.eq("fromMemoryId", memory._id)))
      .take((a?.[1] ?? 0) + linkRoom + 1), a);
    for (const link of links.slice(0, linkRoom)) {
      a = after(a, link);
      const shaped = link.userId === undefined ? await shapeLink(ctx, userId, link) : null;
      if (shaped) items.push(shaped);
    }
    if (links.length > linkRoom) return { items, cursor: LEGACY + JSON.stringify({ m: m ?? undefined, a, id: String(memory._id) }), isDone: false };
    linkRoom -= links.length;
    m = after(m, memory);
    a = null;
    id = null;
  }
  return { items, cursor: LEGACY + JSON.stringify({ m }), isDone: false };
}

export const exportPage = internalQuery({
  args: {
    userId: v.string(),
    kind: v.union(...EXPORT_KINDS.map((kind) => v.literal(kind))),
    cursor: v.union(v.string(), v.null()),
    limit: v.number(),
  },
  handler: async (ctx, { userId, kind, cursor, limit }) => {
    const options = { numItems: limit, cursor };
    const finish = async <T>(page: { page: T[]; continueCursor: string; isDone: boolean }, shape: (row: T) => Promise<unknown>) => ({
      items: (await Promise.all(page.page.map(shape))).filter((item) => item !== null),
      cursor: page.continueCursor,
      isDone: page.isDone,
    });
    if (kind === "knowledgeBases") {
      const page = await ctx.db.query("knowledgeBases").withIndex("by_user", (q) => q.eq("userId", userId)).paginate(options);
      return finish(page, (row) => shapeKnowledgeBase(ctx, userId, row));
    }
    if (kind === "memories") {
      const page = await ctx.db.query("crystalMemories").withIndex("by_purge_user", (q) => q.eq("userId", userId)).paginate(options);
      return finish(page, (row) => shapeMemory(ctx, userId, row));
    }
    if (kind === "messages") {
      const page = await ctx.db.query("crystalMessages").withIndex("by_user_time", (q) => q.eq("userId", userId)).paginate(options);
      return finish(page, (row) => shapeMessage(ctx, userId, row));
    }
    if (kind === "files") {
      const page = await ctx.db.query("crystalAssets").withIndex("by_user", (q) => q.eq("userId", userId)).paginate(options);
      const kept = { ...page, page: page.page.filter((row) => row.status !== "soft_deleted" && row.status !== "hard_deleted") };
      return finish(kept, (row) => shapeFile(ctx, userId, row));
    }
    if (!cursor?.startsWith(LEGACY)) {
      const page = await ctx.db.query("crystalAssociations").withIndex("by_purge_user", (q) => q.eq("userId", userId)).paginate(options);
      const shaped = await finish(page, (row) => shapeLink(ctx, userId, row));
      return page.isDone ? { ...shaped, cursor: LEGACY, isDone: false } : shaped;
    }
    return ownerlessLinks(ctx, userId, cursor.slice(LEGACY.length), limit);
  },
});

export const accountSummary = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => {
    const totals = await getDashboardTotals(ctx, userId);
    const tier = await resolveUserTierFromDb(ctx.db, userId);
    const bases = await ctx.db.query("knowledgeBases").withIndex("by_user", (q) => q.eq("userId", userId)).collect();
    const usage = await ctx.db.query("crystalAssetUsage").withIndex("by_user", (q) => q.eq("userId", userId)).first();
    const hosted = process.env.CRYSTAL_BACKEND !== "local";
    return {
      account: (await sha256Hex(`memorycrystal-account:${userId}`)).slice(0, 32),
      backend: hosted ? "hosted" : "self-hosted",
      plan: hosted ? { tier, memories: TIER_LIMITS[tier].memories, messages: TIER_LIMITS[tier].stmMessages } : { tier: "self-hosted", memories: null, messages: null },
      counts: {
        memories: totals.totalMemories,
        activeMemoriesOutsideKnowledgeBases: nonKbActiveFromTotals(totals),
        messages: totals.totalMessages,
        knowledgeBases: bases.length,
        files: usage?.assetCount ?? 0,
        fileBytes: usage?.usedBytes ?? 0,
      },
    };
  },
});

function pageLimit(kind: ExportKind, raw: string | null): number {
  const { fallback, max } = PAGE_LIMITS[kind];
  const parsed = raw?.trim() ? Number(raw) : NaN;
  return Number.isFinite(parsed) ? Math.min(Math.max(Math.trunc(parsed), 1), max) : fallback;
}

export const accountExport = httpAction(async (ctx, request) => {
  const caller = await authorizeTransfer(ctx, request);
  if (caller instanceof Response) return caller;
  const params = new URL(request.url).searchParams;
  const kind = params.get("kind") as ExportKind | null;
  if (!kind || !EXPORT_KINDS.includes(kind)) return json({ error: `kind must be one of ${EXPORT_KINDS.join(", ")}` }, 400);
  const cursor = params.get("cursor") || null;
  try {
    const page = await ctx.runQuery(internal.crystal.accountExport.exportPage, {
      userId: caller.userId, kind, cursor, limit: pageLimit(kind, params.get("limit")),
    });
    return json({ format: TRANSFER_FORMAT, version: TRANSFER_VERSION, kind, ...page, cursor: page.isDone ? null : page.cursor });
  } catch (error) {
    if (cursor && /cursor/i.test(String((error as Error)?.message))) {
      return json({ error: "Invalid cursor. Use the cursor from the previous page, or leave it out to start again." }, 400);
    }
    throw error;
  }
});

export const accountSummaryRoute = httpAction(async (ctx, request) => {
  const caller = await authorizeTransfer(ctx, request);
  if (caller instanceof Response) return caller;
  const summary = await ctx.runQuery(internal.crystal.accountExport.accountSummary, { userId: caller.userId });
  return json({ format: TRANSFER_FORMAT, version: TRANSFER_VERSION, kinds: EXPORT_KINDS, ...summary });
});
