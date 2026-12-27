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
  /** At most 600 characters (500 for whatDoIKnow and whyDidWe, 400 for preflight); see truncated. */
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
  relevance?: number;
}

interface RecallMessage {
  messageId: string;
  role: string;
  /** At most 200 characters, secrets redacted. */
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
