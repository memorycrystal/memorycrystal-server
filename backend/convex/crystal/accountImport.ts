import { v } from "convex/values";
import { internal } from "../_generated/api";
import type { Doc, Id, TableNames } from "../_generated/dataModel";
import { internalMutation, internalQuery, type MutationCtx, type QueryCtx } from "../_generated/server";
import {
  CLEANERS, IMPORT_KINDS, ItemError, MAX_BATCH_ITEMS, MAX_FILE_META_BYTES, MAX_FILE_REQUEST_BYTES, TRANSFER_VERSION,
  authorizeTransfer, cleanFileMeta, json, type CleanFileMeta, type CleanKnowledgeBase, type CleanLink, type CleanMemory,
  type CleanMessage, type ImportKind,
} from "./accountTransfer.helper";
import { reserveAssetBytes } from "./assets";
import { upsertCleanupProjectionForMemory } from "./cleanupProjection";
import { buildMemoryHashInput, buildMessageDedupeScopeInput, buildMessageHashInput } from "./contentHash";
import { scanMemoryContent } from "./contentScanner";
import { sha256Hex } from "./crypto";
import { applyDashboardTotalsDelta, buildMemoryCreateDelta, getDashboardTotals, nonKbActiveFromTotals, type DashboardTotalsDelta } from "./dashboardTotals";
import { scheduleMemoryEmbedding } from "./embedRetry";
import { ASSET_UPLOAD_CAPS_BYTES, isAcceptedAssetMime, replaceMemoryTriggerRows } from "./mcp";
import { resolveUserTierFromDb } from "./userProfiles";
import { conflictRetryingHttpAction } from "./writeConflicts";
import { readJsonObject } from "./httpErrors";
import { TIER_LIMITS, TIER_STM_TTL_DAYS } from "../../shared/tierLimits";

type MapKind = Doc<"crystalAccountImports">["kind"];
type Need = { kind: "knowledgeBases" | "messages" | "memories"; ref: string; reason: string };
type Result = { ref: string; status: "added" | "present" | "wouldAdd" | "missing" | "skipped"; reason?: string; counts?: true; needs?: Need[] };
const MAP_KIND: Record<ImportKind | "files", MapKind> = {
  knowledgeBases: "knowledgeBase", memories: "memory", messages: "message", files: "file", links: "link",
};
const TABLE: Record<MapKind, TableNames> = {
  knowledgeBase: "knowledgeBases", memory: "crystalMemories", message: "crystalMessages", file: "crystalAssets", link: "crystalAssociations",
};
const LIMIT_MARKER = "account-import-limit:";
const DAY_MS = 24 * 60 * 60 * 1000;

type MemoryLinkKind = "promotedFrom" | "supersedes" | "supersededBy";
type Found = { id: string; via: "map" | "native" } | { deleted: true } | null;
type OwnedRow = { userId?: string; status?: string; fromMemoryId?: Id<"crystalMemories">; toMemoryId?: Id<"crystalMemories"> } | null;

const MISSING = {
  memoryKnowledgeBase: "its knowledge base is not on this account; import knowledge bases first",
  memoryMessage: "a message it was taken from is not on this account; import messages first",
  linkMemory: "a memory it links is not on this account",
  fileKnowledgeBase: "a knowledge base it belongs to is not on this account; import knowledge bases first",
  fileMemory: "a memory it belongs to is not on this account; import memories first",
};

const removed = (row: OwnedRow) => row?.status === "soft_deleted" || row?.status === "hard_deleted";

async function findImported(ctx: QueryCtx, userId: string, kind: MapKind, ref: string): Promise<Found> {
  const mapped = await ctx.db
    .query("crystalAccountImports")
    .withIndex("by_user_kind_origin", (q) => q.eq("userId", userId).eq("kind", kind).eq("originRef", ref))
    .first();
  if (mapped) {
    const id = ctx.db.normalizeId(TABLE[kind], mapped.targetId);
    const row = id ? ((await ctx.db.get(id)) as OwnedRow) : null;
    return row && row.userId === userId && !removed(row) ? { id: mapped.targetId, via: "map" } : { deleted: true };
  }
  const native = ctx.db.normalizeId(TABLE[kind], ref);
  if (!native) return null;
  const row = (await ctx.db.get(native)) as OwnedRow;
  if (!row || !(await ownsNative(ctx, userId, kind, row))) return null;
  return removed(row) ? { deleted: true } : { id: ref, via: "native" };
}

async function ownsNative(ctx: QueryCtx, userId: string, kind: MapKind, row: NonNullable<OwnedRow>): Promise<boolean> {
  if (row.userId === userId) return true;
  if (kind !== "link" || row.userId !== undefined || !row.fromMemoryId || !row.toMemoryId) return false;
  const [from, to] = [await ctx.db.get(row.fromMemoryId), await ctx.db.get(row.toMemoryId)];
  return from?.userId === userId && to?.userId === userId;
}

async function memoryIdFor(ctx: QueryCtx, userId: string, ref: string | undefined): Promise<Id<"crystalMemories"> | undefined> {
  if (ref === undefined) return undefined;
  const found = await findImported(ctx, userId, "memory", ref);
  return found && "id" in found ? (found.id as Id<"crystalMemories">) : undefined;
}

async function knowledgeBaseIdFor(ctx: QueryCtx, userId: string, ref: string | undefined): Promise<Id<"knowledgeBases"> | undefined> {
  if (ref === undefined) return undefined;
  const found = await findImported(ctx, userId, "knowledgeBase", ref);
  return found && "id" in found ? (found.id as Id<"knowledgeBases">) : undefined;
}

async function remember(ctx: MutationCtx, userId: string, kind: MapKind, originRef: string, targetId: string, now: number) {
  const existing = await ctx.db
    .query("crystalAccountImports")
    .withIndex("by_user_kind_origin", (q) => q.eq("userId", userId).eq("kind", kind).eq("originRef", originRef))
    .first();
  if (existing) await ctx.db.patch(existing._id, { targetId, importedAt: now });
  else await ctx.db.insert("crystalAccountImports", { userId, kind, originRef, targetId, importedAt: now });
}

function addDelta(total: DashboardTotalsDelta, delta: DashboardTotalsDelta) {
  for (const [key, value] of Object.entries(delta) as [keyof DashboardTotalsDelta, unknown][]) {
    if (key === "activeMemoriesByStoreDelta") {
      const stores = (total.activeMemoriesByStoreDelta ??= {});
      for (const [store, count] of Object.entries(value as Record<string, number>)) stores[store as keyof typeof stores] = (stores[store as keyof typeof stores] ?? 0) + count;
    } else if (typeof value === "number" && key.endsWith("Delta")) {
      (total as Record<string, number>)[key] = ((total as Record<string, number>)[key] ?? 0) + value;
    } else {
      (total as Record<string, unknown>)[key] = value;
    }
  }
}

async function insertKnowledgeBase(ctx: MutationCtx, userId: string, item: CleanKnowledgeBase) {
  const { ref: _ref, ...fields } = item;
  return ctx.db.insert("knowledgeBases", { userId, ...fields, memoryCount: 0, totalChars: 0 });
}

async function insertMemory(ctx: MutationCtx, userId: string, item: CleanMemory, now: number, delta: DashboardTotalsDelta) {
  for (const text of [item.title, item.content]) {
    const scan = scanMemoryContent(text);
    if (!scan.allowed) throw new ItemError(`blocked by the content scanner (${scan.reason})`);
  }
  const knowledgeBaseId = await knowledgeBaseIdFor(ctx, userId, item.knowledgeBase);
  if (item.knowledgeBase !== undefined && !knowledgeBaseId) throw new ItemError(MISSING.memoryKnowledgeBase);
  const { ref: _ref, knowledgeBase: _kb, sourceMessages, ...fields } = item;
  const sourceMessageIds: Id<"crystalMessages">[] = [];
  for (const ref of sourceMessages ?? []) {
    const found = await findImported(ctx, userId, "message", ref);
    if (!found || !("id" in found)) throw new ItemError(MISSING.memoryMessage);
    sourceMessageIds.push(found.id as Id<"crystalMessages">);
  }
  const contentHash = await sha256Hex(buildMemoryHashInput({ store: item.store, category: item.category, content: item.content }));
  const memoryId = await ctx.db.insert("crystalMemories", {
    userId,
    ...fields,
    ...(knowledgeBaseId ? { knowledgeBaseId } : {}),
    ...(sourceMessageIds.length ? { sourceMessageIds } : {}),
    ...(item.summary ? { summarySource: "imported" as const } : {}),
    ...(item.tags.some((tag) => tag.toLowerCase() === "core") ? { coreTier: true } : {}),
    contentHash,
    embeddingSource: "raw",
    importedAt: now,
  });
  addDelta(delta, buildMemoryCreateDelta({
    store: item.store, archived: item.archived, title: item.title, memoryId: String(memoryId), createdAt: item.createdAt,
    strength: item.strength, accessCount: item.accessCount, knowledgeBaseId,
  }));
  if (item.actionTriggers?.length) await replaceMemoryTriggerRows(ctx, userId, memoryId, item.actionTriggers, item.lastAccessedAt);
  if (item.archived) {
    const row = await ctx.db.get(memoryId);
    if (row) await upsertCleanupProjectionForMemory(ctx, row, now);
  } else {
    await scheduleMemoryEmbedding(ctx, memoryId);
  }
  if (knowledgeBaseId && !item.archived) {
    const base = await ctx.db.get(knowledgeBaseId);
    if (base) await ctx.db.patch(knowledgeBaseId, { memoryCount: base.memoryCount + 1, totalChars: (base.totalChars ?? 0) + item.content.length });
  }
  return memoryId;
}

async function insertMessage(ctx: MutationCtx, userId: string, item: CleanMessage, now: number, ttlDays: number) {
  const contentHash = await sha256Hex(buildMessageHashInput({ role: item.role, content: item.content }));
  const dedupeScopeHash = await sha256Hex(buildMessageDedupeScopeInput({
    userId, role: item.role, contentHash, channel: item.channel, sessionKey: item.sessionKey, turnId: item.turnId, turnMessageIndex: item.turnMessageIndex,
  }));
  const { ref: _ref, ...fields } = item;
  return ctx.db.insert("crystalMessages", {
    userId,
    ...fields,
    expiresAt: now + ttlDays * DAY_MS,
    contentHash,
    dedupeScopeHash,
    ltmExtractedAt: now,
    ltmExtracted: true,
    ltmExtractionSkippedReason: "imported",
  });
}

async function linkState(ctx: QueryCtx, userId: string, item: CleanLink) {
  const from = await memoryIdFor(ctx, userId, item.from);
  const to = await memoryIdFor(ctx, userId, item.to);
  if (!from || !to) return { from, to, missing: true as const };
  return { from, to, missing: false as const, fromRow: (await ctx.db.get(from))!, toRow: (await ctx.db.get(to))! };
}

async function linkPresent(ctx: QueryCtx, userId: string, item: CleanLink): Promise<Found> {
  if (item.kind === "association") return findImported(ctx, userId, "link", item.ref);
  const state = await linkState(ctx, userId, item);
  if (state.missing) return null;
  const current = { promotedFrom: state.fromRow.promotedFrom, supersedes: state.fromRow.supersedesMemoryId, supersededBy: state.fromRow.supersededByMemoryId }[item.kind as MemoryLinkKind];
  return current === state.to ? { id: item.ref, via: "native" } : null;
}

const LINK_FIELD = { promotedFrom: "promotedFrom", supersedes: "supersedesMemoryId", supersededBy: "supersededByMemoryId" } as const;

async function linkRefusal(ctx: QueryCtx, userId: string, item: CleanLink): Promise<string | null> {
  if (item.kind === "association") return null;
  const from = await findImported(ctx, userId, "memory", item.from);
  if (!from || !("id" in from)) return null;
  if (from.via !== "map") return "it would change a memory that was on this account before the import";
  const row = await ctx.db.get(from.id as Id<"crystalMemories">);
  const current = row?.[LINK_FIELD[item.kind as MemoryLinkKind]];
  return current && current !== (await memoryIdFor(ctx, userId, item.to)) ? "the memory already names another memory for this link here" : null;
}

async function applyLink(ctx: MutationCtx, userId: string, item: CleanLink, now: number) {
  const state = await linkState(ctx, userId, item);
  if (state.missing) throw new ItemError(MISSING.linkMemory);
  const refusal = await linkRefusal(ctx, userId, item);
  if (refusal) throw new ItemError(refusal);
  if (item.kind === "association") {
    const link = item as CleanLink & { relationshipType: Doc<"crystalAssociations">["relationshipType"]; weight: number; createdAt: number; updatedAt: number };
    const id = await ctx.db.insert("crystalAssociations", {
      userId, fromMemoryId: state.from, toMemoryId: state.to,
      relationshipType: link.relationshipType, weight: link.weight, createdAt: link.createdAt, updatedAt: link.updatedAt,
    });
    await remember(ctx, userId, "link", item.ref, String(id), now);
    return;
  }
  await ctx.db.patch(state.from, { [LINK_FIELD[item.kind as MemoryLinkKind]]: state.to } as Partial<Doc<"crystalMemories">>);
}

async function needsOf(ctx: QueryCtx, userId: string, kind: ImportKind | "files", value: any): Promise<Need[]> {
  const each = (need: Need["kind"], refs: string[] | undefined, reason: string) => (refs ?? []).map((ref) => ({ kind: need, ref, reason }));
  const wanted: Need[] = kind === "memories"
    ? [...each("knowledgeBases", value.knowledgeBase === undefined ? [] : [value.knowledgeBase], MISSING.memoryKnowledgeBase), ...each("messages", value.sourceMessages, MISSING.memoryMessage)]
    : kind === "links"
      ? each("memories", [value.from, value.to], MISSING.linkMemory)
      : kind === "files"
        ? [...each("knowledgeBases", value.knowledgeBases, MISSING.fileKnowledgeBase), ...each("memories", [...(value.memories ?? []), ...(value.derivedMemories ?? [])], MISSING.fileMemory)]
        : [];
  const needs: Need[] = [];
  for (const need of wanted) {
    const found = await findImported(ctx, userId, MAP_KIND[need.kind], need.ref);
    if (!found || !("id" in found)) needs.push(need);
  }
  return needs;
}

async function present(ctx: QueryCtx, userId: string, kind: ImportKind, item: { ref: string }): Promise<Found> {
  if (kind === "links") return linkPresent(ctx, userId, item as CleanLink);
  return findImported(ctx, userId, MAP_KIND[kind], item.ref);
}

async function limitsFor(ctx: QueryCtx, userId: string) {
  if (process.env.CRYSTAL_BACKEND === "local") return { tier: "self-hosted", memories: null, messages: null, ttlDays: TIER_STM_TTL_DAYS.unlimited };
  const tier = await resolveUserTierFromDb(ctx.db, userId);
  return { tier, memories: TIER_LIMITS[tier].memories, messages: TIER_LIMITS[tier].stmMessages, ttlDays: TIER_STM_TTL_DAYS[tier] };
}

const PLAN_NAMES: Record<string, string> = { free: "Free", starter: "Pro", pro: "Pro", ultra: "Ultra", unlimited: "Unlimited" };

function limitMessage(what: "memories" | "messages", needed: number, held: number, limit: number, tier: string): string {
  return `This import needs room for ${needed.toLocaleString("en-US")} more ${what === "memories" ? "active memories outside knowledge bases" : "messages"}, ` +
    `but the ${PLAN_NAMES[tier] ?? tier} plan allows ${limit.toLocaleString("en-US")} and this account already holds ${held.toLocaleString("en-US")}. ` +
    "Nothing was written. Upgrade the plan or make room, then run the import again.";
}

async function assertRoom(ctx: QueryCtx, userId: string, add: { memories: number; messages: number }) {
  const limits = await limitsFor(ctx, userId);
  if (limits.memories === null && limits.messages === null) return limits;
  const totals = await getDashboardTotals(ctx, userId);
  const held = { memories: nonKbActiveFromTotals(totals), messages: totals.totalMessages };
  for (const what of ["memories", "messages"] as const) {
    const limit = limits[what];
    if (limit !== null && add[what] > 0 && held[what] + add[what] > limit) {
      throw new Error(`${LIMIT_MARKER}${limitMessage(what, add[what], held[what], limit, limits.tier)}`);
    }
  }
  return limits;
}

const countsTowardAllowance = (value: CleanMemory) => !value.archived && value.knowledgeBase === undefined;

export const importBatch = internalMutation({
  args: {
    userId: v.string(),
    kind: v.union(...IMPORT_KINDS.map((kind) => v.literal(kind))),
    items: v.array(v.any()),
    dryRun: v.boolean(),
  },
  handler: async (ctx, { userId, kind, items, dryRun }) => {
    const now = Date.now();
    const results: Result[] = [];
    const ignored: Record<string, number> = {};
    const toAdd: { index: number; value: any }[] = [];
    for (const [index, raw] of items.entries()) {
      const ref = typeof raw?.ref === "string" ? raw.ref.slice(0, 300) : `#${index}`;
      let value: any;
      try {
        const cleaned = CLEANERS[kind](raw);
        value = cleaned.value;
        for (const field of cleaned.ignored) ignored[field] = (ignored[field] ?? 0) + 1;
      } catch (error) {
        if (!(error instanceof ItemError)) throw error;
        results.push({ ref, status: "skipped", reason: error.message });
        continue;
      }
      if (toAdd.some((entry) => entry.value.ref === value.ref)) {
        results.push({ ref, status: "skipped", reason: "appears twice in this batch" });
        continue;
      }
      const found = await present(ctx, userId, kind, value);
      if (found && "deleted" in found) results.push({ ref, status: "skipped", reason: "was imported before and deleted on this account since; not added again" });
      else if (found) results.push({ ref, status: "present" });
      else {
        const limited = kind === "memories" && countsTowardAllowance(value);
        const needs = await needsOf(ctx, userId, kind, value);
        const refusal = kind === "links" ? await linkRefusal(ctx, userId, value) : null;
        if (refusal || (!dryRun && needs.length)) {
          results.push({ ref, status: "skipped", reason: refusal ?? needs[0].reason });
          continue;
        }
        results.push({ ref, status: dryRun ? "wouldAdd" : "added", ...(dryRun && limited ? { counts: true as const } : {}), ...(needs.length ? { needs } : {}) });
        toAdd.push({ index: results.length - 1, value });
      }
    }
    const room = {
      memories: kind === "memories" ? toAdd.filter(({ value }) => countsTowardAllowance(value)).length : 0,
      messages: kind === "messages" ? toAdd.length : 0,
    };
    if (dryRun) return { results, ignored };
    const limits = await assertRoom(ctx, userId, room);
    const delta: DashboardTotalsDelta = {};
    let messagesAdded = 0;
    for (const { index, value } of toAdd) {
      try {
        if (kind === "knowledgeBases") await remember(ctx, userId, "knowledgeBase", value.ref, String(await insertKnowledgeBase(ctx, userId, value)), now);
        else if (kind === "memories") await remember(ctx, userId, "memory", value.ref, String(await insertMemory(ctx, userId, value, now, delta)), now);
        else if (kind === "messages") {
          await remember(ctx, userId, "message", value.ref, String(await insertMessage(ctx, userId, value, now, limits.ttlDays)), now);
          messagesAdded += 1;
        } else await applyLink(ctx, userId, value, now);
      } catch (error) {
        if (!(error instanceof ItemError)) throw error;
        results[index] = { ref: value.ref, status: "skipped", reason: error.message };
      }
    }
    if (messagesAdded) addDelta(delta, { totalMessagesDelta: messagesAdded });
    if (Object.keys(delta).length) await applyDashboardTotalsDelta(ctx, userId, delta);
    return { results, ignored };
  },
});

export const verifyBatch = internalQuery({
  args: { userId: v.string(), kind: v.union(...[...IMPORT_KINDS, "files" as const].map((kind) => v.literal(kind))), items: v.array(v.any()) },
  handler: async (ctx, { userId, kind, items }) => {
    const results: Result[] = [];
    for (const raw of items) {
      const ref = typeof raw?.ref === "string" ? raw.ref.slice(0, 300) : "";
      let found: Found = null;
      if (kind === "links") {
        try {
          found = await present(ctx, userId, kind, CLEANERS.links(raw).value);
        } catch (error) {
          if (!(error instanceof ItemError)) throw error;
        }
      } else if (ref) {
        found = await findImported(ctx, userId, MAP_KIND[kind], ref);
      }
      results.push({ ref, status: found && "id" in found ? "present" : "missing" });
    }
    return { results };
  },
});

export const planCheck = internalQuery({
  args: { userId: v.string(), memories: v.number(), messages: v.number() },
  handler: async (ctx, { userId, memories, messages }) => {
    try {
      const limits = await assertRoom(ctx, userId, { memories, messages });
      return { ok: true as const, tier: limits.tier };
    } catch (error) {
      const message = String((error as Error)?.message ?? error);
      if (!message.includes(LIMIT_MARKER)) throw error;
      return { ok: false as const, error: message.slice(message.indexOf(LIMIT_MARKER) + LIMIT_MARKER.length) };
    }
  },
});

function fileRefusal(meta: CleanFileMeta): { status: 413 | 415; reason: string } | null {
  if (meta.bytes > ASSET_UPLOAD_CAPS_BYTES[meta.kind]) return { status: 413, reason: `larger than this server's ${meta.kind} limit of ${ASSET_UPLOAD_CAPS_BYTES[meta.kind]} bytes` };
  if (!isAcceptedAssetMime(meta.kind, meta.mimeType)) return { status: 415, reason: `${meta.mimeType} is not accepted for a ${meta.kind} file` };
  return null;
}

export const planFiles = internalQuery({
  args: { userId: v.string(), items: v.array(v.any()) },
  handler: async (ctx, { userId, items }) => {
    const results: Result[] = [];
    const ignored: Record<string, number> = {};
    const seen = new Set<string>();
    for (const [index, raw] of items.entries()) {
      const ref = typeof raw?.ref === "string" ? raw.ref.slice(0, 300) : `#${index}`;
      let meta: CleanFileMeta;
      try {
        const cleaned = cleanFileMeta(raw);
        meta = cleaned.value;
        for (const field of cleaned.ignored) ignored[field] = (ignored[field] ?? 0) + 1;
      } catch (error) {
        if (!(error instanceof ItemError)) throw error;
        results.push({ ref, status: "skipped", reason: error.message });
        continue;
      }
      const refusal = fileRefusal(meta);
      const found = await findImported(ctx, userId, "file", meta.ref);
      if (seen.has(meta.ref)) results.push({ ref, status: "skipped", reason: "appears twice in this batch" });
      else if (refusal) results.push({ ref, status: "skipped", reason: refusal.reason });
      else if (found && "deleted" in found) results.push({ ref, status: "skipped", reason: "was imported before and deleted on this account since; not added again" });
      else if (found) results.push({ ref, status: "present" });
      else {
        const needs = await needsOf(ctx, userId, "files", meta);
        results.push({ ref, status: "wouldAdd", ...(needs.length ? { needs } : {}) });
      }
      seen.add(meta.ref);
    }
    return { results, ignored };
  },
});

export const fileState = internalQuery({
  args: { userId: v.string(), ref: v.string() },
  handler: async (ctx, { userId, ref }) => {
    const found = await findImported(ctx, userId, "file", ref);
    return found === null ? "absent" : "deleted" in found ? "deleted" : "present";
  },
});

export const insertImportedFile = internalMutation({
  args: { userId: v.string(), meta: v.any(), storageId: v.id("_storage") },
  handler: async (ctx, { userId, meta, storageId }): Promise<{ status: "added" | "present" | "deleted" | "skipped"; reason?: string; assetId?: Id<"crystalAssets"> }> => {
    const item = cleanFileMeta(meta).value;
    const found = await findImported(ctx, userId, "file", item.ref);
    if (found) return { status: "deleted" in found ? "deleted" : "present" };
    const now = Date.now();
    const resolve = async (refs: string[] | undefined) => {
      const ids = [];
      for (const ref of refs ?? []) {
        const id = await memoryIdFor(ctx, userId, ref);
        if (!id) return null;
        ids.push(id);
      }
      return ids.length ? ids : undefined;
    };
    const knowledgeBaseIds = [];
    for (const ref of item.knowledgeBases ?? []) {
      const id = await knowledgeBaseIdFor(ctx, userId, ref);
      if (!id) return { status: "skipped", reason: MISSING.fileKnowledgeBase };
      knowledgeBaseIds.push(id);
    }
    const sourceMemoryIds = await resolve(item.memories);
    const derivedMemoryIds = await resolve(item.derivedMemories);
    if (sourceMemoryIds === null || derivedMemoryIds === null) return { status: "skipped", reason: MISSING.fileMemory };
    await reserveAssetBytes(ctx, userId, item.bytes);
    const reprocess = item.status !== "skipped";
    const assetId = await ctx.db.insert("crystalAssets", {
      userId,
      kind: item.kind,
      modality: item.modality,
      storageKey: storageId,
      storageProvider: "convex",
      mimeType: item.mimeType,
      extension: item.extension,
      safeDisplayName: item.name,
      bytes: item.bytes,
      checksum: item.sha256,
      status: reprocess ? "uploaded" : item.status,
      visibility: "private",
      source: item.source,
      title: item.title,
      extractedText: item.extractedText,
      transcript: item.transcript,
      summary: item.summary,
      entities: item.entities,
      channel: item.channel,
      sessionKey: item.sessionKey,
      tags: item.tags,
      peerScope: item.peerScope,
      sourceMemoryId: sourceMemoryIds?.[0],
      sourceMemoryIds,
      derivedMemoryIds,
      knowledgeBaseIds: knowledgeBaseIds.length ? knowledgeBaseIds : undefined,
      embedded: false,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    });
    await remember(ctx, userId, "file", item.ref, String(assetId), now);
    if (reprocess) {
      await ctx.scheduler.runAfter(0, internal.crystal.assets.processAssetText, {
        assetId, extractedText: item.extractedText, transcript: item.transcript, summary: item.summary, keepUpdatedAt: true,
      });
    }
    return { status: "added", assetId };
  },
});

function kindOf(value: unknown): ImportKind | null {
  return typeof value === "string" && (IMPORT_KINDS as readonly string[]).includes(value) ? (value as ImportKind) : null;
}

function limitRefusal(error: unknown): Response | null {
  const message = String((error as Error)?.message ?? error);
  const at = message.indexOf(LIMIT_MARKER);
  if (at < 0) return null;
  const text = message.slice(at + LIMIT_MARKER.length).split("\n")[0].replace(/\s+at\s.*$/, "");
  return json({ error: text, code: "plan_limit" }, 403);
}

export const accountImport = conflictRetryingHttpAction(async (ctx, request) => {
  const caller = await authorizeTransfer(ctx, request);
  if (caller instanceof Response) return caller;
  const body = await readJsonObject(request);
  if (body.version !== undefined && body.version !== TRANSFER_VERSION) return json({ error: `This server reads format version ${TRANSFER_VERSION}.` }, 400);
  const mode = body.mode ?? "import";
  const kind = (mode === "verify" || body.dryRun === true) && body.kind === "files" ? "files" : kindOf(body.kind);
  if (!kind) return json({ error: `kind must be one of ${IMPORT_KINDS.join(", ")}` }, 400);
  if (!Array.isArray(body.items) || body.items.length === 0 || body.items.length > MAX_BATCH_ITEMS) {
    return json({ error: `items must be a list of 1 to ${MAX_BATCH_ITEMS} records` }, 400);
  }
  if (mode === "verify") {
    return json(await ctx.runQuery(internal.crystal.accountImport.verifyBatch, { userId: caller.userId, kind, items: body.items }));
  }
  if (mode !== "import") return json({ error: "mode must be import or verify" }, 400);
  if (kind === "files") return json(await ctx.runQuery(internal.crystal.accountImport.planFiles, { userId: caller.userId, items: body.items }));
  try {
    return json(await ctx.runMutation(internal.crystal.accountImport.importBatch, {
      userId: caller.userId, kind, items: body.items, dryRun: body.dryRun === true,
    }));
  } catch (error) {
    const refusal = limitRefusal(error);
    if (refusal) return refusal;
    throw error;
  }
});

export const accountImportCheck = conflictRetryingHttpAction(async (ctx, request) => {
  const caller = await authorizeTransfer(ctx, request);
  if (caller instanceof Response) return caller;
  const body = await readJsonObject(request);
  const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : null);
  const add = { memories: count(body.memories ?? 0), messages: count(body.messages ?? 0), fileBytes: count(body.fileBytes ?? 0) };
  if (add.memories === null || add.messages === null || add.fileBytes === null) {
    return json({ error: "memories, messages and fileBytes must be whole numbers of zero or more" }, 400);
  }
  const plan = await ctx.runQuery(internal.crystal.accountImport.planCheck, { userId: caller.userId, memories: add.memories, messages: add.messages });
  if (!plan.ok) return json({ ok: false, error: plan.error, code: "plan_limit" }, 403);
  const quota = await ctx.runQuery(internal.crystal.assets.getAssetQuotaAvailability, { userId: caller.userId });
  if (add.fileBytes > quota.availableBytes) {
    return json({
      ok: false,
      code: "plan_limit",
      error: `This import needs ${add.fileBytes.toLocaleString("en-US")} bytes of file storage, but only ${quota.availableBytes.toLocaleString("en-US")} of ` +
        `${quota.quotaBytes.toLocaleString("en-US")} are free on this account. Nothing was written. Upgrade the plan or delete files, then run the import again.`,
    }, 403);
  }
  return json({ ok: true, tier: plan.tier });
});

export const accountImportFile = conflictRetryingHttpAction(async (ctx, request) => {
  const caller = await authorizeTransfer(ctx, request);
  if (caller instanceof Response) return caller;
  const declared = Number(request.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > MAX_FILE_REQUEST_BYTES) return json({ error: `A file request may hold at most ${MAX_FILE_REQUEST_BYTES} bytes.` }, 413);
  const metaLength = Number(request.headers.get("x-crystal-import-meta-length") ?? NaN);
  if (!Number.isInteger(metaLength) || metaLength < 2 || metaLength > MAX_FILE_META_BYTES) {
    return json({ error: `X-Crystal-Import-Meta-Length must give the size of the JSON header, 2 to ${MAX_FILE_META_BYTES} bytes.` }, 400);
  }
  const body = new Uint8Array(await request.arrayBuffer());
  if (body.byteLength > MAX_FILE_REQUEST_BYTES) return json({ error: `A file request may hold at most ${MAX_FILE_REQUEST_BYTES} bytes.` }, 413);
  if (body.byteLength <= metaLength) return json({ error: "The request holds no file bytes after its JSON header." }, 400);
  let raw: any;
  let meta: CleanFileMeta;
  try {
    raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.subarray(0, metaLength)));
  } catch {
    return json({ error: "The file's record is not valid: not JSON" }, 400);
  }
  try {
    meta = cleanFileMeta(raw).value;
  } catch (error) {
    const reason = error instanceof ItemError ? error.message : "not a file record";
    const ref = typeof raw?.ref === "string" ? raw.ref.slice(0, 300) : undefined;
    return json({ ...(ref ? { ref } : {}), status: "skipped", reason, error: `The file's record is not valid: ${reason}` }, 400);
  }
  const bytes = body.subarray(metaLength);
  if (bytes.byteLength !== meta.bytes) return json({ ref: meta.ref, status: "skipped", reason: `holds ${bytes.byteLength} bytes, its record says ${meta.bytes}` }, 400);
  const refusal = fileRefusal(meta);
  if (refusal) return json({ ref: meta.ref, status: "skipped", reason: refusal.reason }, refusal.status);
  const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)), (b) => b.toString(16).padStart(2, "0")).join("");
  if (digest !== meta.sha256) return json({ ref: meta.ref, status: "skipped", reason: "its bytes do not match its sha256" }, 400);
  const state = await ctx.runQuery(internal.crystal.accountImport.fileState, { userId: caller.userId, ref: meta.ref });
  if (state === "present") return json({ ref: meta.ref, status: "present" });
  if (state === "deleted") return json({ ref: meta.ref, status: "skipped", reason: "was imported before and deleted on this account since; not added again" });
  const storageId = await ctx.storage.store(new Blob([bytes], { type: meta.mimeType }));
  try {
    const saved = await ctx.runMutation(internal.crystal.accountImport.insertImportedFile, { userId: caller.userId, meta, storageId });
    if (saved.status !== "added") await ctx.storage.delete(storageId);
    if (saved.status === "deleted") return json({ ref: meta.ref, status: "skipped", reason: "was imported before and deleted on this account since; not added again" });
    return json({ ref: meta.ref, status: saved.status, ...(saved.reason ? { reason: saved.reason } : {}) });
  } catch (error) {
    await ctx.storage.delete(storageId).catch(() => undefined);
    if (/Asset storage quota exceeded/.test(String((error as Error)?.message))) {
      return json({ ref: meta.ref, status: "skipped", reason: "the account's file storage is full", code: "plan_limit" }, 403);
    }
    throw error;
  }
});
