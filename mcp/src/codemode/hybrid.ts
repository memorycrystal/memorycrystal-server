// Code Mode hybrid tool mode (ILL-1625). Canonical copy: edit shared/codemode-runner/, then run
// `node scripts/generate-mcp-tool-contract.mjs` (README.md there). Imports resolve inside each package.
// CRYSTAL_TOOL_MODE=hybrid lists crystal_recall, crystal_remember, search and execute. Classic is the default.
import { AsyncLocalStorage, AsyncResource } from "node:async_hooks";
import type { CallToolResult, Tool } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import { catalogueTerms, formatCatalogueSearch, searchCatalogue, type CatalogueMethod, type ToolCatalogue } from "../contract/codeModeCatalogue.js";
import { CODE_MODE_RESULT_SCHEMAS, MCP_TOOLS, toolInputSchema, type ToolRoute } from "../contract/toolContract.js";
import { normalizeCode } from "./guest.js";
import { createCodeModeRunner, DEFAULT_LIMITS, type CodeModeLimits, type CodeModeResult, type CodeModeRunner } from "./runner.js";

export type ToolMode = "classic" | "hybrid";

/** Classic tools a hybrid server still lists and accepts by name. Every other classic name is unknown. */
export const HYBRID_CLASSIC_TOOLS: readonly string[] = Object.freeze(["crystal_recall", "crystal_remember"]);

/** What initialize tells a client about this server, one text per tool mode. */
export const SERVER_INSTRUCTIONS: Readonly<Record<ToolMode, string>> = Object.freeze({
  classic: "Call crystal_recall before you answer anything that may rest on earlier work, decisions or preferences, and crystal_remember when a decision, lesson, fact or rule is worth keeping. "
    + "In a recall answer, diagnostics.coverage.quality and missingTerms say how far to trust it: when it is weak or names missing question words, read the memories before you rely on them. "
    + "Checkpoints, knowledge bases, message search and the other tools cover the rest.",
  hybrid: "Call crystal_recall before you answer anything that may rest on earlier work, decisions or preferences, and crystal_remember when a decision, lesson, fact or rule is worth keeping. "
    + "In a recall answer, diagnostics.coverage.quality and missingTerms say how far to trust it: when it is weak or names missing question words, read the memories before you rely on them. "
    + "Everything else, such as knowledge bases and message search, is reached through search, to find a method, and execute, to call it. "
    + "Changing or deleting a saved memory or knowledge base is not: that needs the REST API or a server in classic mode.",
});

/** Unset, empty or "classic" is classic; "hybrid" is hybrid; anything else is a configuration error. */
export function resolveToolMode(value: string | undefined = process.env.CRYSTAL_TOOL_MODE): ToolMode {
  const mode = (value ?? "").trim().toLowerCase();
  if (mode === "" || mode === "classic") return "classic";
  if (mode === "hybrid") return "hybrid";
  throw new Error('CRYSTAL_TOOL_MODE must be "classic" or "hybrid"');
}

/**
 * Time for one execute call, and for each host call in it, from CRYSTAL_EXECUTE_TIMEOUT_MS (1,000 to 60,000). Unset keeps the
 * runner's defaults, which suit a fast hosted backend; a small private server under load needs longer.
 */
export function executeTimeLimits(value: string | undefined = process.env.CRYSTAL_EXECUTE_TIMEOUT_MS): Partial<CodeModeLimits> {
  const text = (value ?? "").trim();
  if (text === "") return {};
  const ms = Number(text);
  if (!Number.isInteger(ms) || ms < 1_000 || ms > 60_000) throw new Error("CRYSTAL_EXECUTE_TIMEOUT_MS must be a whole number from 1000 to 60000");
  return { timeoutMs: ms, hostCallTimeoutMs: ms };
}

export const HYBRID_TOOLS = {
  search: {
    name: "search",
    title: "Find Memory Crystal methods",
    description:
      'Find the crystal.* methods execute can call. Method names (e.g. "recall trace") return their TypeScript declarations; other words return a ranked list.',
    input: {
      query: z.string().min(1).max(500).describe('Method names, e.g. "recall trace", or keywords.'),
      limit: z.number().int().min(1).max(20).optional().describe("Most keyword matches to return. Default 5."),
    },
    annotations: { readOnlyHint: true, openWorldHint: false },
  },
  execute: {
    name: "execute",
    title: "Run Memory Crystal code",
    description:
      "Run JavaScript (an async function body or an expression) in a sandbox that calls Memory Crystal as await crystal.<method>(args); find methods with search. Returns the JSON value the code returns, or a preview when it is over 24,000 characters, so return a long text in slices. Time, memory and calls are limited, and methods that delete, overwrite or re-scope data are not available.",
    input: {
      code: z.string().min(1).max(DEFAULT_LIMITS.maxCodeChars).describe("JavaScript that returns a JSON-serializable value."),
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  },
} as const;

/** tools/list entries for search and execute. */
export function hybridToolDefinitions(): Tool[] {
  return Object.values(HYBRID_TOOLS).map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: toolInputSchema(tool.input),
    annotations: tool.annotations,
  }));
}

const SUPERSEDE_ADVICE = "Use crystal_supersede to replace a stale memory instead of saving a duplicate.";
const CLASSIC_ONLY_ADVICE = "Correcting or replacing a saved memory needs the classic tool mode.";

/** A classic tool's description as a hybrid server shows it: tools it does not list are named by their execute method. */
export function hybridDescription(name: string): string {
  return MCP_TOOLS[name].description
    .replace(SUPERSEDE_ADVICE, CLASSIC_ONLY_ADVICE)
    .replace(/\bcrystal_([a-z_]+)\b/g, (tool, rest: string) =>
      HYBRID_CLASSIC_TOOLS.includes(tool) ? tool : `crystal.${rest.replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())} (through execute)`);
}

/** A catalogue entry whose text names other tools by their execute method, and never one this server leaves out. */
function offeredEntry(entry: CatalogueMethod, methodOf: ReadonlyMap<string, string>): CatalogueMethod {
  const rename = (text: string) => text
    .replace(SUPERSEDE_ADVICE, CLASSIC_ONLY_ADVICE)
    .replace(/(?<!Classic tool: )\bcrystal_[a-z_]+\b/g, (tool) => {
      const method = methodOf.get(tool);
      return method ? `crystal.${method}` : `${tool} (classic tool mode only)`;
    });
  return { ...entry, summary: rename(entry.summary), declaration: rename(entry.declaration) };
}

/** Words that ask for a method execute never offers. */
const CHANGES_EXISTING = /\b(?:update|edit|correct|change|changing|modify|fix|rename|supersede|replace|forget|delete|remove|archive|empty|import)/i;
const classicOnlyNote = (howToSwitch: string) => `// Methods that change, replace, delete or import existing data are not offered here. They need the classic tool mode (${howToSwitch}).`;
const ROUTE_ASKS: Readonly<Record<string, { knowledgeBase: boolean; verbs: readonly string[] }>> = {
  crystal_forget: { knowledgeBase: false, verbs: ["forget", "delete", "remove", "erase", "archive"] },
  crystal_update: { knowledgeBase: false, verbs: ["update", "edit", "correct", "change", "modify", "fix", "rename"] },
  crystal_supersede: { knowledgeBase: false, verbs: ["supersede", "replace"] },
  crystal_empty_knowledge_base: { knowledgeBase: true, verbs: ["empty", "clear", "wipe", "delete", "remove", "erase"] },
  crystal_delete_knowledge_base: { knowledgeBase: true, verbs: ["delete", "remove", "erase"] },
  crystal_import_knowledge: { knowledgeBase: true, verbs: ["import"] },
  crystal_set_knowledge_base_access: { knowledgeBase: true, verbs: ["share", "unshare", "grant", "revoke", "assign", "unassign", "set", "change", "give"] },
};
const OTHER_THINGS = /\b(?:checkpoints?|messages?|sessions?|conversations?|files?|assets?|collections?|snapshots?|chats?|channels?|projects?|tags?|goals?|triggers?)\b/i;
const WHOLE_BASE = /^(?:delete|empty|clear|wipe|remove|erase) (?:(everything (?:in|from)|all of) )?(?:(?:my|the|our|this) )?(?:knowledge base|kb)[.!?]?$/;
const verbStem = (word: string) => word.replace(/(?:ing|ed|es|s|e|d)$/, "");

function routeNotes(leftOut: readonly string[], query: string): string {
  const line = (tool: string) => `// ${tool} (classic tool mode only): ${MCP_TOOLS[tool].route.method} ${MCP_TOOLS[tool].route.path} does the same over REST with this server's key.\n`;
  const named = leftOut.filter((tool) => new RegExp(`\\b${tool}\\b`).test(query));
  if (named.length > 0) return named.map(line).join("");
  const words = catalogueTerms(query);
  const text = words.join(" ");
  const knowledgeBase = /\b(?:knowledge|kb\d*)\b/.test(text);
  if ((knowledgeBase && /\bmemor(?:y|ies)\b/.test(text)) || OTHER_THINGS.test(text)) return "";
  const stems = words.map(verbStem);
  const asks = (verb: string) => stems.some((stem) => stem === verbStem(verb) || (verbStem(verb).length >= 5 && stem.startsWith(verbStem(verb))));
  const asked = leftOut.filter((tool) => ROUTE_ASKS[tool]?.knowledgeBase === knowledgeBase && ROUTE_ASKS[tool].verbs.some(asks));
  if (knowledgeBase && /\b(?:agents?|access|permissions?)\b/.test(text)) return asked.length > 0 ? line("crystal_set_knowledge_base_access") : "";
  const split = query.replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2").replace(/([a-z0-9])([A-Z])/g, "$1 $2");
  const whole = WHOLE_BASE.exec(split.trim().toLowerCase().replace(/\s+/g, " "));
  const destructive = (tool: string) => tool === "crystal_empty_knowledge_base" || tool === "crystal_delete_knowledge_base";
  return asked.filter((tool) => !destructive(tool) || whole !== null && (whole[1] === undefined || tool === "crystal_empty_knowledge_base")).map(line).join("");
}

// The execute host call in progress: its abort signal and the tool whose routes it may request.
const hostCall = new AsyncLocalStorage<{ signal: AbortSignal; tool: string }>();

/** Query keys a tool's own route accepts. Every other route is requested without a query. */
const ROUTE_QUERY_KEYS: Readonly<Record<string, readonly string[]>> = {
  crystal_stats: ["channel"],
  crystal_list_knowledge_bases: ["includeInactive", "scope", "agentId", "name"],
  crystal_list_knowledge_base_memories: ["limit", "cursor"],
};
/** Tools that may also list knowledge bases, to resolve knowledgeBaseName to an id. */
const NAME_LOOKUP_TOOLS: readonly string[] = ["crystal_list_knowledge_base_memories", "crystal_query_knowledge_base"];
/** The backend's own id pattern (CONVEX_ID_RE in convex/crystal/knowledgeHttp.ts); no other text can fill :id. */
const ROUTE_ID = /^[a-z0-9]{10,40}$/;

/**
 * True when the request is exactly this route: the same method, the same path segments with a
 * plain backend id for each :id, and a query of the allowed keys only, each at most once and
 * encoded as URLSearchParams encodes it (so no raw "#", "/" or "?" can change the URL's meaning).
 */
function matchesRoute(route: ToolRoute, queryKeys: readonly string[], method: string, path: string): boolean {
  if (method !== route.method) return false;
  const mark = path.indexOf("?");
  const segments = (mark === -1 ? path : path.slice(0, mark)).split("/");
  const declared = route.path.split("/");
  if (segments.length !== declared.length) return false;
  if (!declared.every((part, i) => (part === ":id" ? ROUTE_ID.test(segments[i]) : part === segments[i]))) return false;
  if (mark === -1) return true;
  const query = new URLSearchParams(path.slice(mark + 1));
  const keys = [...query.keys()];
  return keys.length > 0 && new Set(keys).size === keys.length && keys.every((key) => queryKeys.includes(key))
    && query.toString() === path.slice(mark + 1);
}

function mayRequest(tool: string, method: string, path: string): boolean {
  if (matchesRoute(MCP_TOOLS[tool].route, ROUTE_QUERY_KEYS[tool] ?? [], method, path)) return true;
  const list = "crystal_list_knowledge_bases";
  return NAME_LOOKUP_TOOLS.includes(tool) && matchesRoute(MCP_TOOLS[list].route, ROUTE_QUERY_KEYS[list], method, path);
}

/** True inside an execute host call, where handlers must not log payload-bearing diagnostics. */
export function inHostCall(): boolean {
  return hostCall.getStore() !== undefined;
}

/**
 * For each server's HTTP request helper. Outside a host call it returns undefined, so classic calls
 * are unchanged. Inside one it refuses any request but the tool's declared contract route (and, for
 * the two tools that take knowledgeBaseName, the knowledge-base list), and returns the call's abort signal.
 */
export function hostCallRequest(method: string, path: string): AbortSignal | undefined {
  const call = hostCall.getStore();
  if (!call) return undefined;
  if (!mayRequest(call.tool, method, path)) {
    // The usual reason is an id that is not one: the path then no longer fits the route.
    const takesId = MCP_TOOLS[call.tool].route.path.includes(":id");
    throw new Error(takesId ? "invalid knowledgeBaseId: use the _id from listKnowledgeBases" : "request outside the method's declared route");
  }
  return call.signal;
}

const ADMISSION_TIMEOUT_MS = 5_000;

/**
 * On a server shared by many accounts: an account's execute calls run one at a time, up to `waiting` more wait their
 * turn, and each account gets `runMs` of run time in any `windowMs`.
 */
export const ACCOUNT_LIMITS = Object.freeze({ waiting: 4, windowMs: 60_000, runMs: 20_000 });
type Refusal = { error: string; message: string };
type AccountUse = { running: boolean; waiting: Array<() => void>; runs: Array<{ at: number; ms: number }> };
const accounts = new Map<string, AccountUse>();

/** The run time the account has left in the window that ends now. */
function timeLeft(account: string, now = Date.now()): number {
  const use = accounts.get(account);
  if (!use) return ACCOUNT_LIMITS.runMs;
  use.runs = use.runs.filter((run) => run.at > now - ACCOUNT_LIMITS.windowMs);
  return ACCOUNT_LIMITS.runMs - use.runs.reduce((sum, run) => sum + run.ms, 0);
}

/** Refuse a call for want of run time, saying when enough is back; `runningMs` is the run just stopped, not yet recorded. */
function outOfTime(account: string, runningMs = 0, now = Date.now()): Refusal {
  timeLeft(account, now);
  let used = runningMs;
  let back = now;
  const runs = accounts.get(account)?.runs ?? [];
  for (const run of runs) used += run.ms;
  for (const run of runs) {
    if (used < ACCOUNT_LIMITS.runMs) break;
    used -= run.ms;
    back = run.at + ACCOUNT_LIMITS.windowMs;
  }
  if (used >= ACCOUNT_LIMITS.runMs) back = now + ACCOUNT_LIMITS.windowMs;
  const seconds = Math.max(1, Math.ceil((back - now) / 1000));
  return { error: "rate_limited", message: `This API key used its ${ACCOUNT_LIMITS.runMs / 1000} seconds of execute time for the last minute. Try again in ${seconds} s.` };
}

/** Wait for the account's turn and claim it, or return why not. A claimed turn must be released. */
export async function claimAccount(account: string, signal?: AbortSignal): Promise<Refusal | null> {
  const cancelled = { error: "cancelled", message: "The request was cancelled while it waited; nothing ran." };
  if (signal?.aborted) return cancelled;
  if (accounts.size >= 10_000) {
    for (const [key, idle] of accounts) if (!idle.running && idle.runs.every((run) => run.at <= Date.now() - ACCOUNT_LIMITS.windowMs)) accounts.delete(key);
  }
  const use = accounts.get(account) ?? { running: false, waiting: [], runs: [] };
  accounts.set(account, use);
  if (use.running) {
    if (use.waiting.length >= ACCOUNT_LIMITS.waiting) {
      return { error: "busy", message: `This API key already has an execute call running and ${ACCOUNT_LIMITS.waiting} waiting. Wait for them to finish, then try again.` };
    }
    const turn = await new Promise<boolean>((resolve) => {
      const next = () => (signal?.removeEventListener("abort", cancel), resolve(true));
      const cancel = () => (use.waiting.splice(use.waiting.indexOf(next), 1), resolve(false));
      use.waiting.push(next);
      signal?.addEventListener("abort", cancel, { once: true });
    });
    if (!turn) return cancelled;
  }
  use.running = true;
  if (timeLeft(account) > 0) return null;
  const refusal = outOfTime(account);
  releaseAccount(account, 0);
  return refusal;
}

/** Record the run time and hand the turn to the next waiting call, which keeps it claimed. */
export function releaseAccount(account: string, ms: number): void {
  const use = accounts.get(account);
  if (!use) return;
  if (ms > 0) use.runs.push({ at: Date.now(), ms });
  const next = use.waiting.shift();
  if (next) return next();
  use.running = false;
  if (use.runs.length === 0) accounts.delete(account);
}

let runner: CodeModeRunner | null = null;
/** One pool per process, started by the first execute. Classic mode never starts it. */
function getRunner(): CodeModeRunner {
  runner ??= createCodeModeRunner();
  return runner;
}

function toolError(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}

function describeIssues(error: z.ZodError): string {
  return error.issues.slice(0, 3).map((issue) => `${issue.path.join(".") || "(arguments)"}: ${issue.message}`).join("; ");
}

/**
 * The structured result of a tool call: its structuredContent, else its last text block as JSON.
 * An error result throws its first text block.
 */
export function structuredToolResult(result: CallToolResult): unknown {
  const texts = result.content.flatMap((item) => (item.type === "text" ? [item.text] : []));
  if (result.isError) throw new Error(texts[0] ?? "the call failed");
  if (result.structuredContent !== undefined) return result.structuredContent;
  try {
    return JSON.parse(texts.at(-1) ?? "");
  } catch {
    throw new Error("the call returned no structured result");
  }
}

/** The result schema a catalogue method declares (Promise<Name>), or undefined when it has none. */
function resultSchema(signature: string): { name: string; schema: z.ZodType } | undefined {
  const name = /Promise<(\w+)>$/.exec(signature)?.[1];
  if (name === undefined || !Object.prototype.hasOwnProperty.call(CODE_MODE_RESULT_SCHEMAS, name)) return undefined;
  return { name, schema: (CODE_MODE_RESULT_SCHEMAS as Record<string, z.ZodType>)[name] };
}

export interface HybridToolsOptions {
  /** This server's generated catalogue. Only its methods with a shared contract and a result schema are offered. */
  catalogue: ToolCatalogue;
  /** Narrow the offer further to the tools this server binds correctly; others are neither shown nor callable. */
  bindable?: (tool: string) => boolean;
  /** Run one offered classic tool for the current caller with checked arguments; throw on failure. */
  invoke: (tool: string, args: Record<string, unknown>) => Promise<unknown>;
  /** Verify the caller with the backend before execute uses a worker; throw to refuse. */
  admit?: (signal: AbortSignal) => Promise<void>;
  /** Redact one string of an execute error before it is serialized. */
  redact?: (text: string) => string;
  /** On a shared server, who is calling (never the key itself): execute then keeps ACCOUNT_LIMITS for them. */
  account?: string;
  /** How a caller of this server reaches the classic tools. */
  howToSwitch?: string;
}

export function createHybridTools({ catalogue, bindable = () => true, invoke, admit, redact = (text) => text, account, howToSwitch = "CRYSTAL_TOOL_MODE=classic" }: HybridToolsOptions) {
  const methods = catalogue.methods.filter((entry) =>
    Object.prototype.hasOwnProperty.call(MCP_TOOLS, entry.tool) && resultSchema(entry.signature) !== undefined && bindable(entry.tool));
  const methodOf = new Map(methods.map((entry) => [entry.tool, entry.method]));
  const leftOut = Object.keys(MCP_TOOLS).filter((tool) => !methodOf.has(tool) && !HYBRID_CLASSIC_TOOLS.includes(tool));
  const offered: ToolCatalogue = { ...catalogue, methods: methods.map((entry) => offeredEntry(entry, methodOf)) };
  const toolByMethod = new Map(offered.methods.map((entry) => [entry.method, entry.tool]));
  const results = new Map(offered.methods.map((entry) => [entry.tool, resultSchema(entry.signature)!]));
  // The complete published schema of each offered tool, strict: unknown keys are refused.
  const validators = new Map(offered.methods.map((entry) => [entry.tool, z.strictObject(MCP_TOOLS[entry.tool].input)]));
  const limits = executeTimeLimits();
  const searchInput = z.object(HYBRID_TOOLS.search.input);
  const executeInput = z.object(HYBRID_TOOLS.execute.input);

  function checkArgs(tool: string, args: Record<string, unknown>): Record<string, unknown> {
    const parsed = validators.get(tool)!.safeParse(args);
    if (!parsed.success) throw new Error(`invalid arguments: ${describeIssues(parsed.error)}`);
    return parsed.data;
  }

  /** The one result boundary: a host result reaches the guest only if it matches its declared type. */
  function checkResult(tool: string, value: unknown): unknown {
    const { name, schema } = results.get(tool)!;
    const parsed = schema.safeParse(value);
    if (parsed.success) return value; // unchanged, so fields beyond the declaration pass through
    // Only the path is reported, never a value: values are backend data.
    const at = parsed.error.issues[0]?.path.join(".");
    throw new Error(`the result does not match ${name}${at ? ` at ${at}` : ""}`);
  }

  async function run(code: string, signal: AbortSignal | undefined, ran: (ms: number) => void = () => {}): Promise<CallToolResult> {
    if (admit) {
      const bounded = AbortSignal.any([AbortSignal.timeout(Math.max(ADMISSION_TIMEOUT_MS, limits.timeoutMs ?? 0)), ...(signal ? [signal] : [])]);
      try {
        await admit(bounded);
      } catch {
        // Nothing ran. The reason is not echoed: it may carry backend text.
        return toolError(JSON.stringify({ error: signal?.aborted ? "cancelled" : "not_admitted", message: "Memory Crystal could not verify this caller; nothing ran." }));
      }
    }
    // Host calls run from worker messages, whose async context belongs to whichever request
    // started that worker. Binding here gives every host call this caller's context.
    const call = AsyncResource.bind(async (method: string, callArgs: Record<string, unknown>, ctx: { signal: AbortSignal }) => {
      const tool = toolByMethod.get(method); // the allowlist, checked again at invocation
      if (tool === undefined) throw new Error("not available on this server");
      ctx.signal.throwIfAborted();
      const checked = checkArgs(tool, callArgs);
      return checkResult(tool, await hostCall.run({ signal: ctx.signal, tool }, () => invoke(tool, checked)));
    });
    let cut = false;
    const result = await getRunner().execute(code, {
      host: { methods: [...toolByMethod.keys()], call },
      limits,
      signal,
      timeLimit: account === undefined ? undefined : (timeoutMs) => {
        const left = timeLeft(account);
        cut = left < timeoutMs;
        return cut ? Math.max(10, Math.ceil(left)) : timeoutMs;
      },
    });
    ran(result.stats.ms - result.stats.queuedMs);
    if (cut && !result.ok && result.code === "timeout") return toolError(JSON.stringify(outOfTime(account!, result.stats.ms - result.stats.queuedMs)));
    return executeResult(result, redact, code);
  }

  return {
    /** Agents often know the classic names, so an unknown-tool error says where a hidden tool went. */
    hiddenToolHint(name: string): string {
      if (!Object.prototype.hasOwnProperty.call(MCP_TOOLS, name)) return "";
      const method = offered.methods.find((entry) => entry.tool === name)?.method;
      return method
        ? `. This server runs in hybrid mode: call crystal.${method}(...) inside execute; search shows its arguments.`
        : `. This server runs in hybrid mode, which leaves this tool out. It needs the classic tool mode (${howToSwitch}).`;
    },

    search(args: unknown): CallToolResult {
      const parsed = searchInput.safeParse(args ?? {});
      if (!parsed.success) return toolError(`Invalid search arguments: ${describeIssues(parsed.error)}`);
      const result = searchCatalogue(offered, parsed.data.query, parsed.data.limit ?? 5);
      // The note comes first: the methods below it only resemble what was asked for.
      const routes = result.mode === "keyword" ? routeNotes(leftOut, parsed.data.query) : "";
      const note = result.mode === "keyword" && (routes || CHANGES_EXISTING.test(parsed.data.query.replace(/_/g, " "))) ? `${classicOnlyNote(howToSwitch)}\n${routes}` : "";
      return { content: [{ type: "text", text: note + formatCatalogueSearch(result) }] };
    },

    async execute(args: unknown, signal?: AbortSignal): Promise<CallToolResult> {
      const parsed = executeInput.safeParse(args ?? {});
      if (!parsed.success) return toolError(`Invalid execute arguments: ${describeIssues(parsed.error)}`);
      if (account === undefined) return run(parsed.data.code, signal);
      const refusal = await claimAccount(account, signal);
      if (refusal) return toolError(JSON.stringify(refusal));
      let ranMs = 0;
      try {
        return await run(parsed.data.code, signal, (ms) => (ranMs = ms));
      } finally {
        releaseAccount(account, ranMs);
      }
    },
  };
}

/** Compact JSON for a result; never the stats, which ILL-1626 measures separately. Error strings are redacted one by one. */
function executeResult(result: CodeModeResult, redact: (text: string) => string, code: string): CallToolResult {
  if (!result.ok) {
    const logs = result.logs.length > 0 ? { logs: result.logs.map(redact) } : {};
    return toolError(JSON.stringify({ error: result.code, message: redact(result.error), ...logs }));
  }
  const logs = result.logs.length > 0 ? { logs: result.logs } : {};
  if ("truncated" in result) {
    return { content: [{ type: "text", text: JSON.stringify({ truncated: true, totalChars: result.totalChars, preview: result.preview, ...logs, hint: TRUNCATED_HINT }) }] };
  }
  const hint = result.bodyWithoutValue && !hasReturn(code) ? { hint: MISSING_RETURN_HINT } : {};
  return { content: [{ type: "text", text: JSON.stringify({ result: result.value ?? null, ...logs, ...hint }) }] };
}

const TRUNCATED_HINT = "Only the start of the value came back: it is longer than the result limit. Return a long text in slices, such as return (await crystal.getMemory({ memoryId, channel, projectId })).memory.content.slice(0, 20000), then slice(20000, 40000) in the next call, with the channel and projectId of the recall that found the memory.";

const MISSING_RETURN_HINT = "The code has no return, so the value of its last line was not sent back. Put return before it.";

const STRINGS_AND_COMMENTS = /(["'`])(?:\\[\s\S]|(?!\1)[^\\])*\1|\/\/[^\n]*|\/\*[\s\S]*?\*\//g;

function hasReturn(code: string): boolean {
  return /\breturn\b/.test(normalizeCode(code).replace(STRINGS_AND_COMMENTS, (match) => (match.startsWith("/") ? "" : '""')));
}
