/**
 * ILL-289 phase-A migration artifact.
 *
 * Deploy and finish this module while the legacy Organic tables still exist.
 * The final v0.9.0 schema deliberately removes those tables; after that this
 * artifact remains only for state/audit reporting and returns `source_removed`
 * instead of treating missing source data as a successful empty migration.
 */
import { inlineMemoryVectorsRetired } from "./memoryVectors";
import { v } from "convex/values";
import { action, internalMutation, internalQuery, mutation, query } from "../_generated/server";
import { internal } from "../_generated/api";
import { getActorForQuery } from "./adminSupport";
import { requireRole } from "./permissions";
import { archiveMemoryAndSyncCleanupProjection } from "./cleanupProjection";

export const LEAN_MIGRATION_KEY = "ill-289-v0.9.0";
export const LEGACY_AUTHORED_SOURCES = ["organicIdeas", "organicSkillSuggestions", "organicEnsembles"] as const;
export const LEGACY_DERIVED_SOURCES = [
  // Mixed authored/derived source tables are retired only after their authored
  // rows have a reconciled item-ledger outcome.
  "organicIdeas", "organicSkillSuggestions", "organicEnsembles",
  "organicProspectiveTraces", "organicActivityLog", "organicEnsembleMemberships",
  "organicAlertBudget", "digestLease", "organicTickState", "organicTickRuns",
  "organicRecallPolicies", "organicReplayReports", "organicRecallLog", "organicRecallStats",
  "crystalAssociations", "crystalNodes", "crystalRelations", "crystalMemoryNodeLinks",
  "crystalGraphEnrichmentSettings", "crystalEnrichmentBacklog",
] as const;

export function assertBackupGate(input: {
  backupId: string;
  backupManifestSha256: string;
  backupVerifiedAt: number;
}, now = Date.now()): void {
  if (!input.backupId.trim()) throw new Error("backupId is required");
  if (!/^[a-f0-9]{64}$/i.test(input.backupManifestSha256)) {
    throw new Error("backup manifest SHA-256 must be a 64-character hex digest");
  }
  if (!Number.isFinite(input.backupVerifiedAt) || input.backupVerifiedAt <= 0 || input.backupVerifiedAt > now) {
    throw new Error("backupVerifiedAt must identify a completed backup verification");
  }
}

const zeroCounts = {
  ideasInventory: 0,
  ideasSource: 0, ideasConverted: 0, ideasSkipped: 0, ideasErrors: 0,
  skillsInventory: 0,
  skillsSource: 0, skillsConverted: 0, skillsSkipped: 0, skillsErrors: 0,
  conflictsInventory: 0,
  conflictsSource: 0, conflictsConverted: 0, conflictsSkipped: 0, conflictsErrors: 0,
  derivedDeleted: 0,
};

const SOURCE_PREFIX = {
  organicIdeas: "ideas",
  organicSkillSuggestions: "skills",
  organicEnsembles: "conflicts",
} as const;

const authoredSourceValidator = v.union(
  v.literal("organicIdeas"),
  v.literal("organicSkillSuggestions"),
  v.literal("organicEnsembles"),
);

export function assertLegalPhaseTransition(current: string, next: string): void {
  const legalNext: Record<string, string> = {
    dry_run: "converting",
    converting: "verified",
    verified: "retiring_derived",
    retiring_derived: "complete",
  };
  if (current !== next && legalNext[current] !== next) {
    throw new Error(`illegal migration phase transition: ${current} -> ${next}`);
  }
}

export function authoredGateReconciles(state: any, ledgerCounts: Record<string, number>): boolean {
  if (!hasRecordedAuthoredInventory(state)) return false;
  return Object.entries(SOURCE_PREFIX).every(([source, prefix]) => {
    const enumeratedAt = state[`${prefix}EnumerationCompletedAt`];
    const inventory = state[`${prefix}Inventory`];
    const processed = state[`${prefix}Source`];
    return Number.isFinite(inventory) && inventory >= 0 && Boolean(enumeratedAt) &&
      processed === inventory && ledgerCounts[source] === inventory &&
      processed === state[`${prefix}Converted`] + state[`${prefix}Skipped`] + state[`${prefix}Errors`] &&
      state[`${prefix}Errors`] === 0;
  });
}

export function hasRecordedAuthoredInventory(state: any): boolean {
  return Number.isFinite(state.inventoryRecordedAt) && state.inventoryRecordedAt > 0 &&
    ["ideas", "skills", "conflicts"].every((prefix) =>
    Number.isSafeInteger(state[`${prefix}Inventory`]) && state[`${prefix}Inventory`] >= 0,
  );
}

export function ledgerSnapshotFromState(state: any): Record<string, number> | null {
  if (!Number.isFinite(state.ledgerVerifiedAt) || state.ledgerVerifiedAt <= 0) return null;
  const counts = {
    organicIdeas: state.ideasLedger,
    organicSkillSuggestions: state.skillsLedger,
    organicEnsembles: state.conflictsLedger,
  };
  return Object.values(counts).every((count) => Number.isSafeInteger(count) && (count as number) >= 0)
    ? counts as Record<string, number>
    : null;
}

async function requireAdmin(ctx: any) {
  const { actorProfile } = await getActorForQuery(ctx);
  requireRole(actorProfile?.roles, "admin");
}

export const begin = mutation({
  args: {
    backupId: v.string(),
    backupManifestSha256: v.string(),
    backupVerifiedAt: v.number(),
  },
  handler: async (ctx, args) => {
    await requireAdmin(ctx);
    assertBackupGate(args);
    const existing = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (existing) {
      if (existing.backupId !== args.backupId || existing.backupManifestSha256 !== args.backupManifestSha256) {
        throw new Error("migration already bound to a different backup manifest");
      }
      return existing;
    }
    const now = Date.now();
    const id = await ctx.db.insert("crystalLeanMigrationState", {
      migrationKey: LEAN_MIGRATION_KEY,
      phase: "dry_run",
      ...args,
      ...zeroCounts,
      createdAt: now,
      updatedAt: now,
    });
    return ctx.db.get(id);
  },
});

export const status = query({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    return ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
  },
});

export const requireAdminForMigrationAction = internalQuery({
  args: {},
  handler: async (ctx) => {
    await requireAdmin(ctx);
    const state = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (!state) throw new Error("migration not initialized");
    assertBackupGate(state);
    return { phase: state.phase, updatedAt: state.updatedAt };
  },
});

/** One read-only page used by the action that independently inventories source rows. */
export const inventoryAuthoredPage = internalQuery({
  args: {
    source: authoredSourceValidator,
    cursor: v.union(v.string(), v.null()),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx: any, args) => {
    const page = await ctx.db.query(args.source as any).paginate({
      cursor: args.cursor,
      numItems: Math.min(Math.max(args.pageSize ?? 200, 1), 500),
    });
    return { count: page.page.length, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const persistMeasuredAuthoredInventory = internalMutation({
  args: { ideas: v.number(), skills: v.number(), conflicts: v.number() },
  handler: async (ctx, args) => {
    const state = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (!state) throw new Error("migration not initialized");
    assertBackupGate(state);
    if (state.phase !== "dry_run") throw new Error("authored inventory must be recorded during dry_run");
    for (const [source, total] of Object.entries(args)) {
      if (!Number.isSafeInteger(total) || total < 0) throw new Error(`${source} inventory must be a non-negative integer`);
    }
    const now = Date.now();
    await ctx.db.patch(state._id, {
      ideasInventory: args.ideas,
      skillsInventory: args.skills,
      conflictsInventory: args.conflicts,
      inventoryRecordedAt: now,
      updatedAt: now,
    });
    return { recordedAt: now, ...args };
  },
});

async function countPaginatedRows(
  ctx: any,
  queryRef: any,
  args: Record<string, unknown>,
  label: string,
): Promise<number> {
  let cursor: string | null = null;
  let total = 0;
  for (let pageNumber = 0; pageNumber < 100_000; pageNumber += 1) {
    const page: any = await ctx.runQuery(queryRef, { ...args, cursor });
    if (!Number.isSafeInteger(page.count) || page.count < 0) throw new Error(`${label} returned an invalid count`);
    total += page.count;
    if (!Number.isSafeInteger(total)) throw new Error(`${label} exceeded the safe integer range`);
    if (page.isDone) return total;
    if (!page.continueCursor || page.continueCursor === cursor) throw new Error(`${label} pagination did not advance`);
    cursor = page.continueCursor;
  }
  throw new Error(`${label} exceeded the pagination safety bound`);
}

/**
 * Independently inventories all authored source tables. Counts are measured by
 * server-side pagination; callers cannot provide or override them.
 */
export const recordAuthoredInventory: any = action({
  args: {},
  handler: async (ctx) => {
    const auth: any = await ctx.runQuery((internal as any).crystal.leanMigration.requireAdminForMigrationAction, {});
    if (auth.phase !== "dry_run") throw new Error("authored inventory must be recorded during dry_run");
    const counts: Record<string, number> = {};
    for (const source of LEGACY_AUTHORED_SOURCES) {
      counts[source] = await countPaginatedRows(
        ctx,
        (internal as any).crystal.leanMigration.inventoryAuthoredPage,
        { source },
        `${source} inventory`,
      );
    }
    return ctx.runMutation((internal as any).crystal.leanMigration.persistMeasuredAuthoredInventory, {
      ideas: counts.organicIdeas,
      skills: counts.organicSkillSuggestions,
      conflicts: counts.organicEnsembles,
    });
  },
});

type Outcome = { outcome: "converted" | "skipped" | "error"; targetMemoryId?: any; reason?: string };

async function alreadyProcessed(ctx: any, sourceTable: string, sourceId: string) {
  return ctx.db.query("crystalLeanMigrationItems").withIndex("by_source", (q: any) =>
    q.eq("migrationKey", LEAN_MIGRATION_KEY).eq("sourceTable", sourceTable).eq("sourceId", sourceId),
  ).unique();
}

async function insertMemory(ctx: any, row: any, kind: "idea" | "skill") {
  const now = Date.now();
  return ctx.db.insert("crystalMemories", {
    userId: row.userId,
    store: kind === "skill" ? "procedural" : "semantic",
    category: kind === "skill" ? "workflow" : "fact",
    title: kind === "skill" ? row.skillName : row.title,
    content: kind === "skill" ? row.content : row.summary,
    metadata: JSON.stringify({
      migratedFrom: kind === "skill" ? "organicSkillSuggestions" : "organicIdeas",
      sourceId: String(row._id),
      original: row,
    }),
    // The source-retaining phase still has the pre-M9 schema where inline
    // embeddings are mandatory. Authored migration is deliberately zero-cost;
    // the empty vector remains text-recallable and is stripped at cutover.
    ...(inlineMemoryVectorsRetired() ? {} : { embedding: [] }),
    strength: 0.8,
    confidence: Math.min(Math.max(row.confidence ?? 0.8, 0), 1),
    valence: 0,
    arousal: 0,
    accessCount: 0,
    lastAccessedAt: now,
    createdAt: row.createdAt ?? now,
    source: "inference",
    channel: row.channel,
    tags: [kind === "skill" ? "migrated:organic-skill" : "migrated:organic-starred"],
    archived: false,
    embeddingSource: "none",
  });
}

async function convertRow(ctx: any, source: string, row: any, dryRun: boolean): Promise<Outcome> {
  if (!row?.userId) return { outcome: "error", reason: "missing_owner" };
  if (source === "organicIdeas") {
    if (row.status !== "starred" && !row.starredAt) return { outcome: "skipped", reason: "not_starred" };
    return dryRun ? { outcome: "converted" } : { outcome: "converted", targetMemoryId: await insertMemory(ctx, row, "idea") };
  }
  if (source === "organicSkillSuggestions") {
    if (row.status !== "accepted" && row.status !== "modified") return { outcome: "skipped", reason: "not_accepted" };
    if (row.activatedMemoryId) {
      const active = await ctx.db.get(row.activatedMemoryId);
      if (active?.userId === row.userId && !active.archived) return { outcome: "converted", targetMemoryId: active._id };
    }
    return dryRun ? { outcome: "converted" } : { outcome: "converted", targetMemoryId: await insertMemory(ctx, row, "skill") };
  }
  // Only explicit, single-winner resolved conflict choices are translated.
  let meta: any;
  try { meta = JSON.parse(row.metadata ?? "{}"); } catch { return { outcome: "error", reason: "invalid_metadata" }; }
  const selected = Array.isArray(meta.selectedMemoryIds) ? meta.selectedMemoryIds : [];
  if (row.ensembleType !== "conflict_group" || meta.status !== "resolved" || selected.length !== 1) {
    return { outcome: "skipped", reason: "not_explicit_single_winner" };
  }
  if (!(row.memberMemoryIds ?? []).some((id: any) => String(id) === String(selected[0]))) {
    return { outcome: "error", reason: "winner_not_a_member" };
  }
  const winner = await ctx.db.get(selected[0] as any);
  const members = await Promise.all((row.memberMemoryIds ?? []).map((id: any) => ctx.db.get(id)));
  if (!winner || winner.userId !== row.userId || members.some((m: any) => !m || m.userId !== row.userId)) {
    return { outcome: "error", reason: "owner_or_member_mismatch" };
  }
  if (winner.archived || winner.supersededByMemoryId || members.some((m: any) =>
    m.knowledgeBaseId !== winner.knowledgeBaseId || m.channel !== winner.channel || m.projectId !== winner.projectId
  )) return { outcome: "error", reason: "inactive_winner_or_scope_mismatch" };
  const losers = members.filter((m: any) => String(m._id) !== String(winner._id));
  if (losers.some((m: any) => m.supersededByMemoryId && String(m.supersededByMemoryId) !== String(winner._id))) {
    return { outcome: "skipped", reason: "existing_supersession_conflict" };
  }
  if (!dryRun) {
    await ctx.db.patch(winner._id, { coreTier: true, tags: [...new Set([...winner.tags, "core", "migrated:organic-conflict-choice"])] });
    const now = Date.now();
    for (const loser of losers) {
      await archiveMemoryAndSyncCleanupProjection(ctx, loser, now, {
        supersededByMemoryId: winner._id,
        supersededAt: now,
      });
    }
  }
  return { outcome: "converted", targetMemoryId: winner._id };
}

/** One bounded page. The operator persists and resubmits `continueCursor`. */
export const migrateAuthoredPage = internalMutation({
  args: {
    source: authoredSourceValidator,
    cursor: v.optional(v.union(v.string(), v.null())),
    pageSize: v.optional(v.number()),
    dryRun: v.boolean(),
  },
  handler: async (ctx: any, args) => {
    const state = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q: any) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (!state) throw new Error("backup-gated migration has not been initialized");
    assertBackupGate(state);
    if (!args.dryRun && state.phase !== "converting") {
      throw new Error("apply requires phase=converting");
    }
    let page;
    try {
      page = await ctx.db.query(args.source as any).paginate({
        cursor: args.cursor ?? null,
        numItems: Math.min(Math.max(args.pageSize ?? 50, 1), 100),
      });
    } catch (error) {
      return { code: "source_removed", source: args.source, error: String(error) };
    }
    const counts = { source: 0, converted: 0, skipped: 0, errors: 0 };
    for (const row of page.page as any[]) {
      if (!args.dryRun && await alreadyProcessed(ctx, args.source, String(row._id))) continue;
      counts.source += 1;
      let outcome: Outcome;
      try { outcome = await convertRow(ctx, args.source, row, args.dryRun); }
      catch (error) { outcome = { outcome: "error", reason: String(error) }; }
      counts[outcome.outcome === "error" ? "errors" : outcome.outcome === "converted" ? "converted" : "skipped"] += 1;
      if (!args.dryRun) await ctx.db.insert("crystalLeanMigrationItems", {
        migrationKey: LEAN_MIGRATION_KEY, sourceTable: args.source, sourceId: String(row._id),
        ownerId: row.userId, ...outcome, createdAt: Date.now(),
      });
    }
    if (!args.dryRun) {
      const prefix = SOURCE_PREFIX[args.source];
      await ctx.db.patch(state._id, {
        [`${prefix}Source`]: state[`${prefix}Source`] + counts.source,
        [`${prefix}Converted`]: state[`${prefix}Converted`] + counts.converted,
        [`${prefix}Skipped`]: state[`${prefix}Skipped`] + counts.skipped,
        [`${prefix}Errors`]: state[`${prefix}Errors`] + counts.errors,
        [`${prefix}EnumerationCompletedAt`]: page.isDone ? Date.now() : state[`${prefix}EnumerationCompletedAt`],
        cursorSource: args.source, cursor: page.continueCursor, updatedAt: Date.now(),
      });
    }
    return { code: "ok", ...counts, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export function countsReconcile(state: any): boolean {
  return ["ideas", "skills", "conflicts"].every((p) =>
    state[`${p}Source`] === state[`${p}Converted`] + state[`${p}Skipped`] + state[`${p}Errors`] &&
    state[`${p}Errors`] === 0,
  );
}

export const inventoryLedgerPage = internalQuery({
  args: {
    source: authoredSourceValidator,
    cursor: v.union(v.string(), v.null()),
    pageSize: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const page = await ctx.db.query("crystalLeanMigrationItems")
      .withIndex("by_migration", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY).eq("sourceTable", args.source))
      .paginate({ cursor: args.cursor, numItems: Math.min(Math.max(args.pageSize ?? 200, 1), 500) });
    return { count: page.page.length, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});

export const transitionPhase = internalMutation({
  args: {
    phase: v.union(v.literal("converting"), v.literal("verified"), v.literal("retiring_derived"), v.literal("complete")),
    approveDerivedRetirement: v.optional(v.boolean()),
    expectedStateUpdatedAt: v.number(),
    ledgerCounts: v.object({
      organicIdeas: v.number(),
      organicSkillSuggestions: v.number(),
      organicEnsembles: v.number(),
    }),
  },
  handler: async (ctx, args) => {
    const state = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (!state) throw new Error("migration not initialized");
    assertBackupGate(state);
    if (state.updatedAt !== args.expectedStateUpdatedAt) {
      throw new Error("migration state changed during the live ledger audit; retry the phase transition");
    }
    assertLegalPhaseTransition(state.phase, args.phase);
    if (args.phase === "converting" && !hasRecordedAuthoredInventory(state)) {
      throw new Error("converting requires a completed independent authored inventory");
    }
    if (["verified", "retiring_derived", "complete"].includes(args.phase) && !authoredGateReconciles(state, args.ledgerCounts)) {
      throw new Error("authored inventory, completed enumeration, outcomes, and item ledger do not reconcile");
    }
    if (args.phase === "retiring_derived" && args.approveDerivedRetirement !== true) {
      throw new Error("derived retirement requires explicit approval");
    }
    if (args.phase === "complete" &&
        !LEGACY_DERIVED_SOURCES.every((source) => (state.derivedSourcesCompleted ?? []).includes(source))) {
      throw new Error("cannot complete before every derived source has a completed enumeration marker");
    }
    const now = Date.now();
    await ctx.db.patch(state._id, {
      phase: args.phase,
      ledgerVerifiedAt: ["verified", "retiring_derived", "complete"].includes(args.phase) ? now : state.ledgerVerifiedAt,
      ideasLedger: args.ledgerCounts.organicIdeas,
      skillsLedger: args.ledgerCounts.organicSkillSuggestions,
      conflictsLedger: args.ledgerCounts.organicEnsembles,
      derivedRetirementApprovedAt: args.phase === "retiring_derived" ? now : state.derivedRetirementApprovedAt,
      completedAt: args.phase === "complete" ? now : undefined,
      updatedAt: now,
    });
    return { phase: args.phase };
  },
});

/** Authenticated phase gate backed by a complete, paginated live-ledger audit. */
export const setPhase: any = action({
  args: {
    phase: v.union(v.literal("converting"), v.literal("verified"), v.literal("retiring_derived"), v.literal("complete")),
    approveDerivedRetirement: v.optional(v.boolean()),
  },
  handler: async (ctx, args) => {
    const state: any = await ctx.runQuery((internal as any).crystal.leanMigration.requireAdminForMigrationAction, {});
    const ledgerCounts: Record<string, number> = {};
    for (const source of LEGACY_AUTHORED_SOURCES) {
      ledgerCounts[source] = await countPaginatedRows(
        ctx,
        (internal as any).crystal.leanMigration.inventoryLedgerPage,
        { source },
        `${source} ledger`,
      );
    }
    return ctx.runMutation((internal as any).crystal.leanMigration.transitionPhase, {
      ...args,
      expectedStateUpdatedAt: state.updatedAt,
      ledgerCounts,
    });
  },
});

export const retireDerivedPage = internalMutation({
  args: { source: v.string(), cursor: v.optional(v.union(v.string(), v.null())), pageSize: v.optional(v.number()) },
  handler: async (ctx: any, args) => {
    if (!(LEGACY_DERIVED_SOURCES as readonly string[]).includes(args.source)) throw new Error("not a derived source table");
    const state = await ctx.db.query("crystalLeanMigrationState")
      .withIndex("by_migrationKey", (q: any) => q.eq("migrationKey", LEAN_MIGRATION_KEY)).unique();
    if (!state || state.phase !== "retiring_derived" || !state.derivedRetirementApprovedAt) {
      throw new Error("derived deletion refused: backup, count audit, verification, and approval are required");
    }
    assertBackupGate(state);
    const ledgerCounts = ledgerSnapshotFromState(state);
    if (!ledgerCounts || !authoredGateReconciles(state, ledgerCounts)) {
      throw new Error("derived deletion refused: authored inventory or ledger parity changed");
    }
    let page;
    try { page = await ctx.db.query(args.source as any).paginate({ cursor: args.cursor ?? null, numItems: Math.min(Math.max(args.pageSize ?? 50, 1), 100) }); }
    catch (error) { return { code: "source_removed", source: args.source, error: String(error) }; }
    // Count parity is necessary but never makes an authored row disposable.
    // Throwing rolls back this whole page, including earlier deletions.
    for (const row of page.page as any[]) {
      if ((LEGACY_AUTHORED_SOURCES as readonly string[]).includes(args.source)) {
        const item = await alreadyProcessed(ctx, args.source, String(row._id));
        const disposableSkip = item?.outcome === "skipped" && (
          (args.source === "organicIdeas" && item.reason === "not_starred" && row.status !== "starred" && !row.starredAt) ||
          (args.source === "organicSkillSuggestions" && item.reason === "not_accepted" && row.status !== "accepted" && row.status !== "modified") ||
          (args.source === "organicEnsembles" && row.ensembleType !== "conflict_group")
        );
        if (!item || item.ownerId !== row.userId || (item.outcome !== "converted" && !disposableSkip)) {
          throw new Error(`authored preservation blocks retirement: ${args.source}/${row._id}`);
        }
        if (item.outcome === "converted") {
          const target = item.targetMemoryId ? await ctx.db.get(item.targetMemoryId) : null;
          if (!target || target.userId !== row.userId) throw new Error(`preserved authored target missing: ${args.source}/${row._id}`);
        }
      }
      await ctx.db.delete(row._id);
    }
    const completed = new Set<string>(state.derivedSourcesCompleted ?? []);
    if (page.isDone) completed.add(args.source);
    await ctx.db.patch(state._id, {
      derivedDeleted: state.derivedDeleted + page.page.length,
      derivedSourcesCompleted: [...completed],
      updatedAt: Date.now(),
    });
    return { code: "ok", deleted: page.page.length, isDone: page.isDone, continueCursor: page.continueCursor };
  },
});
