// Code Mode result types (ILL-1623, ILL-1649). Input to scripts/generate-mcp-tool-catalogue.mjs.
// Each top-level declaration is emitted once into exact-name search results that
// reference it. Shapes are the JSON the shared route + trimmer returns
// (packages/mcp-server/src/recall-result.ts, convex/crystal/mcp.ts mcpTrace and
// mcpGetMemory); the local server's Code Mode bindings return the same shapes.
// Fields the backend may omit are optional. Each type a method returns has a runtime schema in
// toolContract.ts (CODE_MODE_RESULT_SCHEMAS) that hybrid execute enforces.
// mcp-server/tests/code-mode-typed-discovery.test.mjs checks that each schema matches its declaration
// and type-checks real results from both servers against these declarations.

/** Memory store. */
type MemoryStore = "sensory" | "episodic" | "semantic" | "procedural" | "prospective";

/** Memory category. */
type MemoryCategory = "decision" | "lesson" | "person" | "rule" | "event" | "fact" | "goal" | "skill" | "workflow" | "conversation";

interface RecallMemory {
  memoryId: string;
  title: string;
  /** At most 600 characters (500 for whatDoIKnow and whyDidWe, 400 for preflight, 200 for wake); see truncated. */
  content: string;
  /** Set when content was cut; crystal.getMemory returns the full text. */
  truncated?: true;
  store: MemoryStore;
  category: MemoryCategory;
  tags: string[];
  score?: number;
  createdAt?: number;
  source?: string;
  /** Human-readable age, e.g. "3d". */
  age?: string;
  stale?: true;
  contradicted?: true;
  superseded?: true;
  /** The memoryId of a newer memory on the same subject. */
  possiblyOutdatedBy?: string;
  /** Pass the same channel to read or change this memory by ID. */
  channel?: string;
  /** The part of a long memory that matched the query. Private servers only. */
  passage?: string;
  relevance?: number;
}

interface RecallMessage {
  messageId: string;
  role: string;
  /** At most 200 characters (300 for recent and searchMessages, 150 for wake), secrets redacted. */
  content: string;
  channel?: string;
  sessionKey?: string;
  timestamp?: number;
  score?: number;
  relevance?: number;
}

interface RecallResult {
  memories: RecallMemory[];
  messageMatches: RecallMessage[];
  degraded?: boolean;
  /** Includes messageMatchesAvailable and messageScan when the message lane ran. */
  retrieval?: Record<string, unknown>;
  warnings?: unknown;
  /** Set when a call without channel found nothing: what it searched, and to repeat it with the chat's channel. */
  channelHint?: string;
  /** How well the memories answer the query; the note says what to do when the answer is weak or none. */
  diagnostics?: { coverage?: { quality: "strong" | "weak" | "none"; note?: string; missingTerms?: string[] } };
}

interface TraceResult {
  memory: { title: string; content: string; store: MemoryStore; category: MemoryCategory };
  /** null when no source conversation is linked or visible; see reason. */
  snapshot: null | {
    /** The first 10 and last 10 messages when there are more than 20. */
    messages: { role: string; content: string; timestamp?: number }[];
    messageCount: number;
    omittedCount: number;
    createdAt?: number;
    reason?: string;
  };
  reason?: string;
}

interface GetMemoryResult {
  memory: {
    id: string;
    title: string;
    content: string;
    store: MemoryStore;
    category: MemoryCategory;
    tags: string[];
    metadata?: string;
    createdAt: number;
    lastAccessedAt?: number;
    accessCount?: number;
    strength?: number;
    confidence?: number;
    source?: string;
    channel?: string;
    archived?: boolean;
    supersedesMemoryId?: string;
    supersededByMemoryId?: string;
    supersededAt?: number;
  };
}

/** whyDidWe when no decision memory matched: related non-decision context instead. */
interface WhyDidWeFallback {
  decision: string;
  reasoning: string;
  relatedMemories: [];
  /** At most 5 related memories of any category. */
  fallbackMemories: RecallMemory[];
}

/** Decision memories as a RecallResult, or a WhyDidWeFallback when none matched; test with "fallbackMemories" in result. */
type WhyDidWeResult = RecallResult | WhyDidWeFallback;

interface BuildInfo {
  commit: string;
  dirty: boolean;
  builtAt: string | null;
  source: string;
}

/** Authenticated liveness. A plane or check that was not probed says so; it is not a failure. */
interface HealthResult {
  ok: boolean;
  status: string;
  version: string;
  computedAt: number;
  readiness: string;
  checks: Record<string, string>;
  planes: Record<string, string>;
  /** The backend's build; serverBuild is the hosted MCP server's own. */
  build: BuildInfo;
  serverBuild?: BuildInfo;
}

interface AccountStats {
  total: number;
  archived: number;
  /** Active memories per store. */
  byStore: Record<string, number>;
  apiKeyLabel: string | null;
  account: { userId: string; email: string | null; name: string | null };
}

interface CheckpointList {
  checkpoints: {
    id: string;
    label: string;
    description?: string;
    createdAt: number;
    channel?: string;
    sessionKey?: string;
    semanticSummary?: string;
    tags: string[];
    memoryCount: number;
  }[];
  /** Checkpoints this tier keeps, and how many exist now. */
  allowance: number;
  retainedCount: number;
  snapshotCap: number;
  tier: string;
}

interface CreatedCheckpoint {
  ok: true;
  id: string;
  memoryCount: number;
  allowance: number;
  retainedCount: number;
  snapshotCap: number;
  tier: string;
}

/** CheckpointList for mode "list", else CreatedCheckpoint. */
type CheckpointResult = CheckpointList | CreatedCheckpoint;

interface WakeResult {
  briefing: string;
  lastCheckpoint: { label: string; createdAt: number } | null;
  /** At most 5 of each. */
  recentMemories: RecallMemory[];
  recentMessages: RecallMessage[];
}

interface MessagesResult {
  messages: RecallMessage[];
  /** searchMessages only. Pass nextOffset as offset for the next page. */
  pagination?: { limit: number; offset: number; returned: number; hasMore: boolean; nextOffset: number | null };
  /** Set when a call without channel and sessionKey found nothing: what it searched, and to repeat it with the chat's channel. */
  channelHint?: string;
}

interface RememberedMemory {
  ok: true;
  id: string;
  /** At most 3 similar memories that already exist. */
  relatedExisting?: { memoryId: string; title: string; createdAt: number }[];
  /** Set when the same text was already saved; id is that memory. */
  deduped?: true;
  freshnessWarning?: unknown;
  /** Notes about the saved text, such as a value that is masked when it is read back. */
  warnings?: string[];
}

/** RememberedMemory, or skipped when the backend saved nothing. */
type RememberResult = RememberedMemory | { ok: true; skipped: true; reason: string };

interface CreatedKnowledgeBase {
  knowledgeBaseId: string;
}

interface KnowledgeBase {
  _id: string;
  name: string;
  description?: string;
  isActive: boolean;
  memoryCount: number;
  totalChars?: number;
  /** Agents that can read it: every agent when absent, none when empty. */
  agentIds?: string[];
  scope?: string;
  sourceType?: string;
  sourceRole?: string;
  peerScopePolicy?: "strict" | "permissive";
  createdAt: number;
  updatedAt: number;
}

interface KnowledgeBaseList {
  knowledgeBases: KnowledgeBase[];
}

interface KnowledgeBaseMemories {
  knowledgeBaseId: string;
  memories: {
    id: string;
    title: string;
    content: string;
    dedupeKey: string | null;
    chunkKind: string | null;
    isKbParent: boolean | null;
    channel: string | null;
    createdAt: number;
  }[];
  isDone: boolean;
  /** Pass as cursor for the next page while isDone is false. */
  continueCursor: string;
}

interface KnowledgeBaseQueryResult {
  knowledgeBase: KnowledgeBase;
  /** Full content, best match first. Also empty when this agent cannot read the knowledge base. */
  memories: {
    memoryId: string;
    title: string;
    content: string;
    store: MemoryStore;
    category: MemoryCategory;
    tags: string[];
    createdAt?: number;
    vectorScore?: number;
    textMatchScore?: number;
  }[];
  /** Why nothing was searched, for example because this agent may not read the knowledge base. */
  warnings?: string[];
}
