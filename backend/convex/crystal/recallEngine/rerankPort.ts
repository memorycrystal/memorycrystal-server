import type { ActionCtx } from "../../_generated/server";
import { internal } from "../../_generated/api";
import { requestHedged, type HedgeAdmission } from "../hedgedRequest";
import { isCostBreakerEnabled, mergeCostBudgetResults } from "../recallBudgetPolicy";
import {
  OPENROUTER_CHAT_COMPLETIONS_ENDPOINT,
  recordMissingOpenRouterKey,
  requestOpenRouter,
  type OpenRouterGatewayResult,
} from "../providerGateway";
import { awaitEnqueue } from "../requestEnqueues";
import { readRerankReply, rerankRetryPrompt, type RerankReplyFault } from "./rerank";
import type { RecallPorts, RerankReply, RerankTrace } from "./types";

/** The model request is aborted after RECALL_RERANK_TIMEOUT_MS milliseconds, this default when unset or invalid. */
export const RECALL_RERANK_DEFAULT_TIMEOUT_MS = 1_500;

/** The rerank timeout: RECALL_RERANK_TIMEOUT_MS when it is an integer from 100 to 5,000, otherwise the default. */
export function recallRerankTimeoutMs(): number {
  const value = Number(process.env.RECALL_RERANK_TIMEOUT_MS?.trim());
  return Number.isInteger(value) && value >= 100 && value <= 5_000 ? value : RECALL_RERANK_DEFAULT_TIMEOUT_MS;
}

/**
 * One identical rerank request is sent when the first has not answered in RECALL_RERANK_HEDGE_DELAY_MS milliseconds,
 * this default when unset or invalid. google/gemini-3.5-flash-lite answers in about 710 ms at p50 but its tail passes
 * the 1,500 ms timeout inside Convex (Oct 2026); a hedged call answers in about 700 + 710 ms instead.
 */
export const RECALL_RERANK_DEFAULT_HEDGE_DELAY_MS = 700;

/** The hedge delay: RECALL_RERANK_HEDGE_DELAY_MS when it is an integer from 100 to 5,000, otherwise the default. */
export function recallRerankHedgeDelayMs(): number {
  const value = Number(process.env.RECALL_RERANK_HEDGE_DELAY_MS?.trim());
  return Number.isInteger(value) && value >= 100 && value <= 5_000 ? value : RECALL_RERANK_DEFAULT_HEDGE_DELAY_MS;
}
export const RECALL_RERANK_RETRY_MIN_MS = 800;
type RerankRetryCause = RerankReplyFault | "blank" | "timeout" | "provider_error";
export type RerankRetry = { cause: RerankRetryCause; outcome: RerankRetryCause | "rescued" | "unsent"; trace?: RerankTrace };
const SOURCE = "mcp.recallRerank";

/**
 * The OpenRouter `reasoning` field for the answer check: RECALL_RERANK_REASONING=off asks the model not to reason, so a
 * reasoning model cannot spend the whole token budget before answering. Unset or any other value sends no field, since
 * some models refuse a request that disables reasoning.
 */
export function recallRerankReasoning(): { reasoning: { effort: "none"; exclude: true } } | null {
  return process.env.RECALL_RERANK_REASONING?.trim().toLowerCase() === "off"
    ? { reasoning: { effort: "none", exclude: true } }
    : null;
}

/** The OpenRouter model id in RECALL_RERANK_MODEL, or null when unset or blank: the stage is off. */
export function recallRerankModel(): string | null {
  return process.env.RECALL_RERANK_MODEL?.trim() || null;
}

/** Counts one rerank request as an external call on the recall cost-breaker ledger. */
function debitRerankRequest(ctx: ActionCtx, userId: string, reason: string) {
  return ctx.runMutation(internal.crystal.costBreaker.debitUserAndGlobal, {
    userId,
    surface: "recall",
    estimatedExternalCalls: 1,
    reason,
  });
}

/** Credits back one debited rerank request that was not sent. */
async function creditRerankRequest(ctx: ActionCtx, userId: string, dayKey: string, leg: "first" | "hedge" | "retry") {
  await ctx.runMutation(internal.crystal.costBreaker.creditUnsentExternalCalls, {
    userId,
    surface: "recall",
    dayKey,
    externalCalls: 1,
  }).catch(() => {
    console.warn(`[costBreaker] rerank_${leg}_credit_failures=1`);
  });
}

/**
 * Debits a hedge or retry request before it is sent, as the first was: benchmark keys are not debited. A failed
 * debit, a breaker in emergency or a passed deadline sends nothing and the earlier answer stands; a debit for a
 * request that is not sent is credited back.
 */
async function admitRerankRequest(
  ctx: ActionCtx,
  args: { userId: string; benchmarkRecall: boolean; deadline: number; source: string; leg: "hedge" | "retry" },
): Promise<HedgeAdmission | null> {
  const { userId, deadline, leg } = args;
  // The first request can still be recording its timeout at the deadline; a hedge sent then could not answer.
  if (Date.now() >= deadline) return null;
  if (args.benchmarkRecall || !isCostBreakerEnabled()) return { release: async () => {} };
  const budget = await debitRerankRequest(ctx, userId, `${args.source}.${leg}`).catch(() => {
    console.warn(`[costBreaker] rerank_${leg}_debit_failures=1`);
    return null;
  });
  if (!budget) return null;
  const admission: HedgeAdmission = { release: () => creditRerankRequest(ctx, userId, budget.dayKey, leg) };
  if (!mergeCostBudgetResults(budget.user, budget.global).emergency && Date.now() < deadline) return admission;
  await awaitEnqueue(ctx, admission.release());
  return null;
}

/**
 * One rerank call on the account's own OpenRouter key. The call is counted on the recall cost-breaker ledger (except
 * for benchmark keys, which recall never debits) and skipped while the breaker is in emergency; the gateway records the
 * provider outcome. With `hedge` (recall), a slow call is hedged with one identical request, counted the same way, and
 * both share the RECALL_RERANK_TIMEOUT_MS deadline; a reply that is not a usable answer over `candidates` does not end
 * the race. When the race ends on no usable answer, a timeout or a 5xx, one retry, counted the same way, gets the time
 * left before the deadline and at least RECALL_RERANK_RETRY_MIN_MS. Without `hedge` (the deep health probe, which
 * measures one request) exactly one request is sent and the caller's signal aborts it. Only a failure reason comes back
 * on failure, never prompt or reply text.
 */
export async function requestRerank(
  ctx: ActionCtx,
  args: { userId: string; benchmarkRecall: boolean; model: string; prompt: string; source?: string } & (
    // `signal?: never`: a hedged call takes no caller signal (neither request would honour it). Excess-property checks
    // reject one only in an inline object literal; this rejects it in an object built beforehand too.
    | { hedge: true; candidates: number; signal?: never }
    | { hedge?: false; candidates?: never; signal?: AbortSignal }
  ),
): Promise<RerankReply> {
  // The gateway and the cost ledger attribute the call to its caller: recall, or the deep health probe.
  const source = args.source ?? SOURCE;
  const [credential, budget] = await Promise.all([
    ctx.runQuery(internal.crystal.providerSettings.resolveOpenRouterKeyForUser, {
      userId: args.userId,
      includeShared: false,
    }) as Promise<{ apiKey: string | null; keyLast4: string | null }>,
    args.benchmarkRecall || !isCostBreakerEnabled()
      ? null
      : debitRerankRequest(ctx, args.userId, source).catch(() => "unavailable" as const),
  ]);
  // A debit that failed leaves the call unaccounted, so the paid request is not made.
  if (budget === "unavailable") return { ok: false, reason: "cost_budget_unavailable" };
  const apiKey = credential.apiKey;
  const creditFirst = () => (budget ? awaitEnqueue(ctx, creditRerankRequest(ctx, args.userId, budget.dayKey, "first")) : undefined);
  if (!apiKey) {
    await recordMissingOpenRouterKey(ctx, { userId: args.userId, keyLast4: credential.keyLast4, source, endpointKind: "chat_completions", model: args.model }).catch(() => {});
    await creditFirst();
    return { ok: false, reason: "missing_key" };
  }
  if (budget && mergeCostBudgetResults(budget.user, budget.global).emergency) {
    await creditFirst();
    return { ok: false, reason: "cost_budget_exceeded" };
  }
  const attempts: RerankAttempt[] = [];
  const send = async (signal: AbortSignal | undefined, timeoutMs: number, leg: "first" | "hedge" | "retry", prompt = args.prompt): Promise<RerankAttempt> => {
    const gateway = await requestOpenRouter(ctx, {
      userId: args.userId,
      apiKey,
      keyLast4: credential.keyLast4,
      endpoint: OPENROUTER_CHAT_COMPLETIONS_ENDPOINT,
      source,
      timeoutMs,
      ...(signal ? { signal } : {}),
      body: rerankRequestBody(args.model, prompt),
      headers: { "HTTP-Referer": "https://memorycrystal.ai", "X-Title": "Memory Crystal" },
    });
    const content = gateway.ok ? replyText(gateway.payload) : "";
    // A success with no usable answer (blank, or not the requested JSON) does not end a hedged race: the status is
    // not a 4xx, so the other request, when one is in flight, can still answer. The trace records a blank either way.
    const ok = gateway.ok && content.trim().length > 0 && (!args.hedge || readRerankReply(content, args.candidates).keep !== null);
    attempts.push({ ok, status: gateway.status, gateway, content, leg });
    return attempts[attempts.length - 1];
  };
  const deadline = Date.now() + recallRerankTimeoutMs();
  let sent = 0;
  // Unhedged callers (the deep health probe) send exactly one request, aborted by their own signal.
  // Hedged: a usable reply, a thrown error or a permanent 4xx from either request ends the race; a 429 is not hedged.
  const first = !args.hedge
    ? await send(args.signal, recallRerankTimeoutMs(), "first")
    : await requestHedged(ctx, {
        delayMs: recallRerankHedgeDelayMs(),
        // With a deadline, requestHedged always passes the time left at dispatch.
        send: (signal, remainingMs) => send(signal, remainingMs!, sent++ === 0 ? "first" : "hedge"),
        admit: () => admitRerankRequest(ctx, { userId: args.userId, benchmarkRecall: args.benchmarkRecall, deadline, source, leg: "hedge" }),
        // Admission is asynchronous, so the time left is read again at dispatch; none left sends nothing.
        deadline: { at: deadline, expired: () => DEADLINE_PASSED },
      });
  const retrySend = (timeoutMs: number, prompt: string) => send(undefined, timeoutMs, "retry", prompt);
  const { answer: result, retry } = args.hedge ? await retryRerank(ctx, first, attempts, { ...args, source, deadline, send: retrySend }) : { answer: first };
  const { gateway, content } = result;
  const emptyLegs = attempts.flatMap(({ gateway, content, leg }) => (gateway.ok && content.trim().length === 0 && leg !== "none" ? [leg] : []));
  const trace = { ...rerankTrace(result), ...(emptyLegs.length > 0 ? { emptyLegs } : {}) };
  const retried = retry ? { retry } : {};
  // The gateway reports an unreachable request, or one past its deadline, as a timeout.
  if (!gateway.ok) return { ok: false, reason: gateway.failureClass === "timeout" ? "timeout" : "provider_error", trace, ...retried };
  return { ok: true, content, trace, ...retried };
}

async function retryRerank(
  ctx: ActionCtx,
  raced: RerankAttempt,
  attempts: RerankAttempt[],
  args: {
    userId: string;
    benchmarkRecall: boolean;
    source: string;
    candidates: number;
    prompt: string;
    deadline: number;
    send: (timeoutMs: number, prompt: string) => Promise<RerankAttempt>;
  },
): Promise<{ answer: RerankAttempt; retry?: RerankRetry }> {
  const unusable = attempts.find((attempt) => attempt.gateway.ok && attempt.content.trim().length > 0 && !attempt.ok);
  const first = !raced.ok && unusable ? unusable : raced;
  const refused = attempts.some(({ gateway }) => !gateway.ok && gateway.failureClass !== "aborted" && !transient(gateway));
  const cause = !refused && first.leg !== "none" ? attemptFault(first, args.candidates) : null;
  if (!cause) return { answer: first };
  const retryDeadline = Math.max(args.deadline, Date.now() + RECALL_RERANK_RETRY_MIN_MS);
  const admission = await admitRerankRequest(ctx, { ...args, deadline: retryDeadline, leg: "retry" });
  const remainingMs = retryDeadline - Date.now();
  if (!admission || remainingMs <= 0) {
    if (admission) await awaitEnqueue(ctx, admission.release());
    return { answer: first, retry: { cause, outcome: "unsent" } };
  }
  const sameFault = cause === "timeout" || cause === "provider_error";
  const retried = await args.send(remainingMs, sameFault ? args.prompt : rerankRetryPrompt(args.prompt));
  const outcome = attemptFault(retried, args.candidates);
  if (!outcome) return { answer: retried, retry: { cause, outcome: "rescued" } };
  return { answer: first, retry: { cause, outcome, trace: rerankTrace(retried) } };
}

function transient(gateway: Extract<OpenRouterGatewayResult, { ok: false }>): boolean {
  return gateway.failureClass === "timeout" || (gateway.status >= 500 && gateway.status <= 599);
}

function attemptFault(attempt: RerankAttempt, candidates: number): RerankRetryCause | null {
  if (attempt.ok) return null;
  if (!attempt.gateway.ok) return attempt.gateway.failureClass === "timeout" ? "timeout" : "provider_error";
  if (attempt.content.trim().length === 0) return "blank";
  const read = readRerankReply(attempt.content, candidates);
  return read.keep ? null : read.fault;
}

/** The answer-check chat request: deterministic, JSON only, 64 tokens, with the reasoning switch when set. */
function rerankRequestBody(model: string, prompt: string) {
  return {
    model,
    temperature: 0,
    max_tokens: 64,
    response_format: { type: "json_object" },
    messages: [{ role: "user", content: prompt }],
    ...recallRerankReasoning(),
  };
}

/** One rerank request's outcome; `ok` only when the provider answered with reply text. */
type RerankAttempt = { ok: boolean; status: number; gateway: OpenRouterGatewayResult; content: string; leg: RerankTrace["leg"] };

/**
 * The reply text: a string `content`, or the string `text` of every part of a `content` array joined, except reasoning
 * parts (a `type` containing "reasoning"); otherwise empty.
 */
function replyText(payload: unknown): string {
  const content = (payload as any)?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const isReasoning = (part: any) => typeof part.type === "string" && part.type.includes("reasoning");
  return content.map((part) => (part && typeof part.text === "string" && !isReasoning(part) ? part.text : "")).join("");
}

/** finish_reason values the operator log names; any other value, or none, is logged as "other". */
const FINISH_REASONS = new Set(["stop", "length", "content_filter", "tool_calls", "error"]);
/** Upstream providers OpenRouter routes the answer-check models to; any other name, or none, is logged as "other". */
const PROVIDERS = new Set(["Google", "Google AI Studio", "Google Vertex", "Anthropic", "OpenAI", "Amazon Bedrock", "Azure"]);

/** `value` when it is on the allow-list, otherwise "other": the log never carries upstream free text. */
function allowListed(value: unknown, allowed: Set<string>): string {
  return typeof value === "string" && allowed.has(value) ? value : "other";
}

/** HTTP statuses the operator log names; the gateway can report an upstream payload error code as the status. */
const STATUSES = new Set([0, 200, 400, 401, 402, 403, 404, 408, 409, 413, 422, 429, 500, 502, 503, 504]);

function statusClass(status: number): RerankTrace["statusClass"] {
  if (!Number.isInteger(status)) return "none";
  if (status >= 200 && status <= 299) return "2xx";
  if (status >= 400 && status <= 499) return "4xx";
  if (status >= 500 && status <= 599) return "5xx";
  return "none";
}

function rerankTrace(attempt: RerankAttempt): RerankTrace {
  const payload = attempt.gateway.ok ? (attempt.gateway.payload as any) : null;
  return {
    leg: attempt.leg,
    status: STATUSES.has(attempt.status) ? attempt.status : "other",
    statusClass: statusClass(attempt.status),
    contentLength: attempt.content.length,
    finishReason: allowListed(payload?.choices?.[0]?.finish_reason, FINISH_REASONS),
    provider: allowListed(payload?.provider, PROVIDERS),
  };
}

/** The answer for a request that would be dispatched at or past its deadline: a timeout, without a provider call. */
const DEADLINE_PASSED: RerankAttempt = {
  ok: false,
  status: 0,
  gateway: { ok: false, status: 0, failureClass: "timeout", category: "transient", errorMessage: null },
  content: "",
  leg: "none",
};

/** The rerank port when RECALL_RERANK_MODEL names a model, otherwise undefined and the stage is off. */
export function createRerankPort(ctx: ActionCtx, userId: string, benchmarkRecall: boolean): RecallPorts["rerank"] {
  const model = recallRerankModel();
  if (!model) return undefined;
  return {
    model,
    complete: (prompt, candidates) => requestRerank(ctx, { userId, benchmarkRecall, model, prompt, hedge: true, candidates }),
  };
}
