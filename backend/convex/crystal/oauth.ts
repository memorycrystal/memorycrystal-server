import { v } from "convex/values";
import type { MutationCtx, QueryCtx } from "../_generated/server";
import { internalMutation, internalQuery, mutation, query } from "../_generated/server";
import { stableUserId } from "./auth";
import { checkAndIncrementWindow } from "./httpAuth";
import {
  ACCESS_TOKEN_TTL_MS, CODE_PREFIX, CODE_TTL_MS, MAX_GRANTS_PER_USER, oauthAccessRecord, oauthConfig, ownResource, randomSecret, redirectHost,
  redirectIsLoopback, redirectWith, REFRESH_TOKEN_TTL_MS, REQUEST_TTL_MS, SCOPE_TEXT, sha256Hex, SUBJECT_PREFIX,
  UNUSED_CLIENT_TTL_MS, USED_REFRESH_TOKENS_KEPT,
} from "./oauthRules.helper";

const REGISTER_PER_MINUTE = 30;
const AUTHORIZE_PER_MINUTE = 600;
const REFRESH_PER_MINUTE = 30;
const PURGE_BATCH = 20;
const GRANTS_READ = MAX_GRANTS_PER_USER * 4;

type Failure = { ok: false; error: string; description: string; retryAfterSec?: number };
const fail = (error: string, description: string, retryAfterSec?: number): Failure => ({ ok: false, error, description, retryAfterSec });

async function purgeExpired(ctx: MutationCtx, table: "crystalOAuthClients" | "crystalOAuthRequests" | "crystalOAuthGrants" | "crystalOAuthTokens", now: number) {
  const rows = await ctx.db.query(table).withIndex("by_expires_at", (q) => q.gt("expiresAt", 0).lt("expiresAt", now)).take(PURGE_BATCH);
  for (const row of rows) await ctx.db.delete(row._id);
}

async function revokeSubject(ctx: MutationCtx, subject: string) {
  const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", subject)).first();
  if (grant) await ctx.db.delete(grant._id);
  for (const token of await ctx.db.query("crystalOAuthTokens").withIndex("by_subject", (q) => q.eq("subject", subject)).collect()) {
    await ctx.db.delete(token._id);
  }
}

async function noteActivity(ctx: MutationCtx, userId: string, now: number) {
  const row = await ctx.db.query("crystalOAuthActivity").withIndex("by_user", (q) => q.eq("userId", userId)).first();
  if (row) await ctx.db.patch(row._id, { lastUsedAt: now });
  else await ctx.db.insert("crystalOAuthActivity", { userId, lastUsedAt: now });
}

const TOO_MANY_APPS = `${MAX_GRANTS_PER_USER} apps are connected already. Disconnect one first.`;

async function atGrantLimit(ctx: MutationCtx, userId: string, now: number) {
  let live = 0;
  for (const grant of await ctx.db.query("crystalOAuthGrants").withIndex("by_user", (q) => q.eq("userId", userId)).take(GRANTS_READ)) {
    if (grant.expiresAt > now) live++;
    else await revokeSubject(ctx, grant.subject);
  }
  return live >= MAX_GRANTS_PER_USER;
}

export const registerClient = internalMutation({
  args: { clientId: v.string(), clientName: v.optional(v.string()), redirectUris: v.array(v.string()) },
  handler: async (ctx, args) => {
    const now = Date.now();
    const limit = await checkAndIncrementWindow(ctx, "oauth-register", REGISTER_PER_MINUTE);
    if (!limit.allowed) return fail("temporarily_unavailable", "Too many apps are registering right now. Try again in a minute.", limit.retryAfterSec);
    await purgeExpired(ctx, "crystalOAuthClients", now);
    await ctx.db.insert("crystalOAuthClients", { ...args, createdAt: now, expiresAt: now + UNUSED_CLIENT_TTL_MS });
    return { ok: true as const, issuedAt: Math.floor(now / 1000) };
  },
});

export const getClient = internalQuery({
  args: { clientId: v.string() },
  handler: async (ctx, { clientId }) => {
    const client = await ctx.db.query("crystalOAuthClients").withIndex("by_client_id", (q) => q.eq("clientId", clientId)).first();
    if (!client || (client.expiresAt !== undefined && client.expiresAt <= Date.now())) return null;
    return { clientName: client.clientName, redirectUris: client.redirectUris };
  },
});

export const createRequest = internalMutation({
  args: {
    requestHash: v.string(), clientId: v.string(), clientName: v.optional(v.string()), clientHost: v.optional(v.string()),
    redirectUri: v.string(), codeChallenge: v.string(), state: v.optional(v.string()), scope: v.string(), resource: v.string(),
  },
  handler: async (ctx, args) => {
    const now = Date.now();
    await purgeExpired(ctx, "crystalOAuthRequests", now);
    await ctx.db.insert("crystalOAuthRequests", { ...args, createdAt: now, expiresAt: now + REQUEST_TTL_MS, status: "pending" });
  },
});

export const admitAuthorize = internalMutation({
  args: { kind: v.union(v.literal("cimd"), v.literal("registered")) },
  handler: async (ctx, { kind }) => {
    const limit = await checkAndIncrementWindow(ctx, `oauth-authorize:${kind}`, AUTHORIZE_PER_MINUTE);
    return limit.allowed ? { ok: true as const } : fail("temporarily_unavailable", "Too many sign-ins are starting right now. Try again in a minute.", limit.retryAfterSec);
  },
});

async function pendingRequest(ctx: QueryCtx, requestHash: string, now: number) {
  const request = await ctx.db.query("crystalOAuthRequests").withIndex("by_request_hash", (q) => q.eq("requestHash", requestHash)).first();
  if (!request || request.status !== "pending" || request.expiresAt <= now) return null;
  return request;
}

export type ConsentView = {
  ok: true;
  consentToken: string;
  clientName: string | null;
  clientHost: string | null;
  redirectHost: string;
  redirectIsLoopback: boolean;
  scope: string;
  expiresAt: number;
};

export async function openConsent(ctx: MutationCtx, userId: string, requestId: string): Promise<ConsentView | Failure> {
  const now = Date.now();
  const request = await pendingRequest(ctx, await sha256Hex(requestId), now);
  if (!request) return fail("not_found", "This sign-in request has expired or was already used. Start again from the app.");
  if (request.userId !== undefined && request.userId !== userId) return fail("other_account", "Another account opened this sign-in request. Start again from the app.");
  const consentToken = randomSecret("");
  await ctx.db.patch(request._id, { userId, consentHash: await sha256Hex(consentToken) });
  return {
    ok: true,
    consentToken,
    clientName: request.clientName ?? null,
    clientHost: request.clientHost ?? null,
    redirectHost: redirectHost(request.redirectUri),
    redirectIsLoopback: redirectIsLoopback(request.redirectUri),
    scope: SCOPE_TEXT,
    expiresAt: request.expiresAt,
  };
}

export async function decideConsent(
  ctx: MutationCtx, userId: string, requestId: string, consentToken: string, approve: boolean,
): Promise<{ ok: true; redirectTo: string } | Failure> {
  const config = oauthConfig();
  if (!config) return fail("not_found", "Sign-in is off on this server.");
  const now = Date.now();
  const request = await pendingRequest(ctx, await sha256Hex(requestId), now);
  if (!request || request.userId !== userId || request.consentHash !== await sha256Hex(consentToken)) {
    return fail("not_found", "This sign-in request has expired, was already used, or was opened elsewhere. Start again from the app.");
  }
  if (!approve) {
    await ctx.db.patch(request._id, { status: "denied", consentHash: undefined });
    return { ok: true, redirectTo: redirectWith(request.redirectUri, { error: "access_denied", error_description: "The user declined.", state: request.state, iss: config.issuer }) };
  }
  if (await atGrantLimit(ctx, userId, now)) return fail("too_many_apps", TOO_MANY_APPS);
  const code = randomSecret(CODE_PREFIX);
  await ctx.db.patch(request._id, {
    status: "approved", consentHash: undefined, codeHash: await sha256Hex(code),
    subject: randomSecret(SUBJECT_PREFIX), expiresAt: now + CODE_TTL_MS,
  });
  return { ok: true, redirectTo: redirectWith(request.redirectUri, { code, state: request.state, iss: config.issuer }) };
}

async function issueTokens(ctx: MutationCtx, subject: string, userId: string, accessHash: string, refreshHash: string, now: number) {
  await ctx.db.insert("crystalOAuthTokens", { tokenHash: accessHash, kind: "access", subject, userId, createdAt: now, expiresAt: now + ACCESS_TOKEN_TTL_MS });
  await ctx.db.insert("crystalOAuthTokens", { tokenHash: refreshHash, kind: "refresh", subject, userId, createdAt: now, expiresAt: now + REFRESH_TOKEN_TTL_MS });
}

const tokenArgs = { accessHash: v.string(), refreshHash: v.string(), clientId: v.string(), resource: v.optional(v.string()) };

export const exchangeCode = internalMutation({
  args: { ...tokenArgs, codeHash: v.string(), challenge: v.string(), redirectUri: v.optional(v.string()) },
  handler: async (ctx, args) => {
    const config = oauthConfig();
    const now = Date.now();
    const request = await ctx.db.query("crystalOAuthRequests").withIndex("by_code_hash", (q) => q.eq("codeHash", args.codeHash)).first();
    if (!config || !request || !request.subject || !request.userId) return fail("invalid_grant", "The code is not valid.");
    if (request.status === "used") {
      await revokeSubject(ctx, request.subject);
      return fail("invalid_grant", "The code was already used. Every token issued with it is now revoked.");
    }
    if (request.status !== "approved" || request.expiresAt <= now) return fail("invalid_grant", "The code has expired.");
    await ctx.db.patch(request._id, { status: "used" });
    if (args.clientId !== request.clientId) return fail("invalid_grant", "The code was issued to another client.");
    if (args.redirectUri !== undefined && args.redirectUri !== request.redirectUri) return fail("invalid_grant", "redirect_uri differs from the authorization request.");
    if (args.challenge !== request.codeChallenge) return fail("invalid_grant", "code_verifier does not match the code_challenge.");
    if (args.resource !== undefined && ownResource(config, args.resource) !== request.resource) return fail("invalid_target", "resource differs from the authorization request.");
    if (await atGrantLimit(ctx, request.userId, now)) return fail("invalid_grant", TOO_MANY_APPS);
    await ctx.db.insert("crystalOAuthGrants", {
      subject: request.subject, userId: request.userId, clientId: request.clientId, clientName: request.clientName, clientHost: request.clientHost,
      redirectUri: request.redirectUri, scope: request.scope, resource: request.resource, createdAt: now, lastUsedAt: now,
      expiresAt: now + REFRESH_TOKEN_TTL_MS,
    });
    const client = await ctx.db.query("crystalOAuthClients").withIndex("by_client_id", (q) => q.eq("clientId", request.clientId)).first();
    if (client?.expiresAt !== undefined) await ctx.db.patch(client._id, { expiresAt: undefined });
    await noteActivity(ctx, request.userId, now);
    await issueTokens(ctx, request.subject, request.userId, args.accessHash, args.refreshHash, now);
    await purgeExpired(ctx, "crystalOAuthTokens", now);
    await purgeExpired(ctx, "crystalOAuthGrants", now);
    return { ok: true as const, scope: request.scope };
  },
});

export const refreshTokens = internalMutation({
  args: { ...tokenArgs, presentedHash: v.string() },
  handler: async (ctx, args) => {
    const config = oauthConfig();
    const now = Date.now();
    const token = await ctx.db.query("crystalOAuthTokens").withIndex("by_token_hash", (q) => q.eq("tokenHash", args.presentedHash)).first();
    if (!config || !token || token.kind !== "refresh") return fail("invalid_grant", "The refresh token is not valid.");
    const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", token.subject)).first();
    if (!grant) return fail("invalid_grant", "The refresh token is not valid.");
    if (token.usedAt !== undefined) {
      await revokeSubject(ctx, grant.subject);
      return fail("invalid_grant", "The refresh token was already used. The connection is revoked; sign in again.");
    }
    if (token.expiresAt <= now || args.clientId !== grant.clientId || ownResource(config, grant.resource) === null) {
      return fail("invalid_grant", "The refresh token is not valid.");
    }
    if (args.resource !== undefined && ownResource(config, args.resource) !== grant.resource) return fail("invalid_target", "resource differs from the original grant.");
    const rows = await ctx.db.query("crystalOAuthTokens").withIndex("by_subject", (q) => q.eq("subject", grant.subject)).collect();
    if (rows.filter((row) => row.kind === "access" && row.createdAt > now - 60_000).length >= REFRESH_PER_MINUTE) {
      return fail("temporarily_unavailable", "Too many refreshes. Try again in a minute.", 60);
    }
    await ctx.db.patch(token._id, { usedAt: now });
    await ctx.db.patch(grant._id, { lastUsedAt: now, expiresAt: now + REFRESH_TOKEN_TTL_MS });
    await noteActivity(ctx, grant.userId, now);
    const used = rows.filter((row) => row.kind === "refresh" && row.usedAt !== undefined).sort((a, b) => b.usedAt! - a.usedAt!).slice(USED_REFRESH_TOKENS_KEPT - 1);
    for (const row of [...rows.filter((row) => row.kind === "access" && row.expiresAt <= now), ...used]) {
      await ctx.db.delete(row._id);
    }
    await issueTokens(ctx, grant.subject, grant.userId, args.accessHash, args.refreshHash, now);
    return { ok: true as const, scope: grant.scope };
  },
});

export const accessRecord = internalQuery({
  args: { keyHash: v.string() },
  handler: (ctx, { keyHash }) => oauthAccessRecord(ctx, keyHash),
});

export const tokenInfo = internalQuery({
  args: { tokenHash: v.string() },
  handler: async (ctx, { tokenHash }) => {
    const config = oauthConfig();
    const now = Date.now();
    const token = await ctx.db.query("crystalOAuthTokens").withIndex("by_token_hash", (q) => q.eq("tokenHash", tokenHash)).first();
    if (!config || !token || token.kind !== "access" || token.expiresAt <= now) return null;
    const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", token.subject)).first();
    const resource = grant ? ownResource(config, grant.resource) : null;
    if (!grant || !resource) return null;
    return { subject: grant.subject, resource, scope: grant.scope, clientId: grant.clientId, expiresAt: token.expiresAt };
  },
});

export type ConnectedApp = { id: string; name: string | null; clientHost: string | null; redirectHost: string; createdAt: number; lastUsedAt: number | null };

async function connectedApps(ctx: QueryCtx, userId: string): Promise<ConnectedApp[]> {
  const now = Date.now();
  const grants = await ctx.db.query("crystalOAuthGrants").withIndex("by_user", (q) => q.eq("userId", userId)).take(GRANTS_READ);
  return grants.filter((grant) => grant.expiresAt > now).sort((a, b) => b.createdAt - a.createdAt).map((grant) => ({
    id: grant.subject,
    name: grant.clientName ?? null,
    clientHost: grant.clientHost ?? null,
    redirectHost: redirectHost(grant.redirectUri),
    createdAt: grant.createdAt,
    lastUsedAt: grant.lastUsedAt ?? null,
  }));
}

async function disconnect(ctx: MutationCtx, userId: string, id: string): Promise<boolean> {
  const grant = await ctx.db.query("crystalOAuthGrants").withIndex("by_subject", (q) => q.eq("subject", id)).first();
  if (!grant || grant.userId !== userId) return false;
  await revokeSubject(ctx, id);
  return true;
}

export const ownerOpenConsent = internalMutation({
  args: { userId: v.string(), request: v.string() },
  handler: async (ctx, { userId, request }) => openConsent(ctx, userId, request),
});

export const ownerDecideConsent = internalMutation({
  args: { userId: v.string(), request: v.string(), consentToken: v.string(), approve: v.boolean() },
  handler: async (ctx, { userId, request, consentToken, approve }) => decideConsent(ctx, userId, request, consentToken, approve),
});

export const ownerConnectedApps = internalQuery({
  args: { userId: v.string() },
  handler: async (ctx, { userId }) => connectedApps(ctx, userId),
});

export const ownerDisconnectApp = internalMutation({
  args: { userId: v.string(), id: v.string() },
  handler: async (ctx, { userId, id }) => disconnect(ctx, userId, id),
});

async function viewer(ctx: QueryCtx): Promise<string> {
  const identity = await ctx.auth.getUserIdentity();
  if (!identity) throw new Error("Unauthenticated");
  return stableUserId(identity.subject);
}

export const viewerOpenConsent = mutation({
  args: { request: v.string() },
  handler: async (ctx, { request }) => openConsent(ctx, await viewer(ctx), request),
});

export const viewerDecideConsent = mutation({
  args: { request: v.string(), consentToken: v.string(), approve: v.boolean() },
  handler: async (ctx, { request, consentToken, approve }) => decideConsent(ctx, await viewer(ctx), request, consentToken, approve),
});

export const viewerConnectedApps = query({
  args: {},
  handler: async (ctx) => connectedApps(ctx, await viewer(ctx)),
});

export const viewerDisconnectApp = mutation({
  args: { id: v.string() },
  handler: async (ctx, { id }) => disconnect(ctx, await viewer(ctx), id),
});
