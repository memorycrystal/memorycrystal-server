/**
 * Which memories a request on one channel may see. Every recall function needs this rule, and Convex loads the whole
 * module of a function for each call, so it lives here and not in the large `knowledgeBases` module, which still exports it.
 */

// Registry of agent-prefix scopes that run in a multi-peer context (e.g.
// Telegram bots where {prefix}:{peerId} identifies the end-user). This is used
// for non-KB peer memory isolation and KB write admission; KB query visibility
// itself is global per agentId.
export const PEER_CAPABLE_SCOPES: ReadonlySet<string> = new Set([
  "peer-coach",
  "support-coach",
]);

// Bare forms of these multi-tenant/group-capable channel families do not name
// one safe conversation scope. Proactive extraction uses this registry to fail
// closed before creating a memory; exact scoped forms remain eligible.
export const AMBIGUOUS_BARE_CHANNEL_SCOPES: ReadonlySet<string> = new Set([
  ...PEER_CAPABLE_SCOPES,
  "discord",
  "slack",
]);

export const normalizeScope = (scope?: string) => {
  if (typeof scope !== "string") {
    return undefined;
  }

  const normalized = scope.trim();
  return normalized.length > 0 ? normalized : undefined;
};

export const isNonKnowledgeBaseMemoryVisibleInChannel = (
  memoryChannel?: string,
  channel?: string
) => {
  const normalizedChannel = normalizeScope(channel);
  const normalizedMemoryChannel = normalizeScope(memoryChannel);
  if (!normalizedChannel) {
    // SECURITY (2026-07-02 cross-tenant recall leak): an UNSCOPED recall returns
    // ONLY global (channel-less) non-KB memories. Any channel-scoped memory is
    // private to its conversation/peer and must never leak to a recall that did
    // not scope to that channel — on a multi-peer account (e.g. the coach) the
    // old `return true` exposed every peer's + dev-session's private memories.
    // Callers wanting their scoped memories must pass their channel.
    return !normalizedMemoryChannel;
  }

  if (normalizedChannel.includes(":")) {
    // Scoped request (e.g. "coder:general" or "myapp:511172388"):
    // show exact matches AND unscoped memories whose channel matches
    // either the prefix (agent name) or suffix (base channel).
    if (normalizedMemoryChannel === normalizedChannel) return true;
    if (!normalizedMemoryChannel) return false; // scoped channels exclude global memories
    const colonIndex = normalizedChannel.indexOf(":");
    const prefix = normalizedChannel.slice(0, colonIndex);
    const suffix = normalizedChannel.slice(colonIndex + 1);
    // Group channels (e.g. "discord:group:<id>", "slack:group:<id>") are shared
    // multi-participant contexts. Bare-prefix memories ("discord") mix every
    // peer/agent's data and other participants may write differently-scoped
    // memories, so allowing prefix OR suffix matches here would surface another
    // agent's private memories into the group. Only the exact channel (handled
    // above) is visible — same fail-closed rule as numeric peer scoping.
    // Detection is case-insensitive and also catches a bare ":group" tail so
    // the fail-closed guard doesn't depend on the producer's exact casing or
    // format; matching itself stays exact on the original strings.
    const isGroupScoped = /(^|:)group(:|$)/.test(normalizedChannel.toLowerCase());
    if (isGroupScoped) {
      return false; // only exact match (handled above) is allowed
    }
    // When the suffix is a numeric peer ID (e.g. "511172388"), this is a
    // peer-scoped channel. Bare-prefix memories ("myapp") contain a
    // mix of all peers' data, so allowing prefix matches would leak other
    // clients' memories. Only exact matches are safe for peer channels.
    const isPeerScoped = /^\d+$/.test(suffix);
    if (isPeerScoped) {
      return false; // only exact match (handled above) is allowed
    }
    return normalizedMemoryChannel === prefix || normalizedMemoryChannel === suffix;
  }

  // Bare (colon-less) query channel. If it is a peer-capable agent scope
  // (e.g. "peer-coach") used WITHOUT a ":<peerId>" suffix, this is a BROAD
  // peer-mode query that cannot identify which peer it belongs to. Per the
  // 2026-07-02 cross-tenant contract it must FAIL CLOSED: surface no non-KB
  // memory at all — not channel-less globals, not memories tagged with the bare
  // scope itself — because a misrouted/broad peer session must never receive
  // another peer's OR the operator's private memories. Shared/global content
  // for these agents flows through KBs, which are agent-gated and unaffected.
  if (PEER_CAPABLE_SCOPES.has(normalizedChannel)) {
    return false;
  }

  if (!normalizedMemoryChannel) {
    return true;
  }

  if (normalizedMemoryChannel.includes(":")) {
    return false;
  }

  return normalizedMemoryChannel === normalizedChannel;
};

/**
 * A checkpoint listed for `channel`: one saved in exactly that channel, or with no channel at all an unscoped request sees
 * only checkpoints saved without one. Like memories, a private channel's checkpoints never reach an unscoped list.
 */
export const checkpointVisibleInChannel = (checkpointChannel?: string, channel?: string) => {
  const normalizedChannel = normalizeScope(channel);
  return normalizedChannel ? normalizeScope(checkpointChannel) === normalizedChannel : !normalizeScope(checkpointChannel);
};
