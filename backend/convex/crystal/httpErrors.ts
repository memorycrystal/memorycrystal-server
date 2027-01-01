// What a caller sees when a request cannot be served: a reason it can act on, or a plain 500.
// Convex's own answer to an uncaught error carries a stack trace with source paths, so none may reach it.

import { AGENT_STAMP_METADATA_ERROR } from "./agentStamp";
import { memoryBlockedReason } from "./writeInput";

/** Refuses a request with a message for the caller. Throw it anywhere inside an HTTP handler. */
export class HttpInputError extends Error {
  constructor(message: string, readonly status = 400) {
    super(message);
    this.name = "HttpInputError";
  }
}

export function jsonError(error: string, status: number): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/** The request's JSON object. No body reads as `{}`; anything else that is not an object is refused. */
export async function readJsonObject(request: Request): Promise<any> {
  const text = await request.text();
  if (!text.trim()) return {};
  let body: unknown;
  try {
    // Text cut in the middle of an emoji leaves half a character, which the database cannot store.
    body = /\\u[dD][89a-fA-F]/.test(text)
      ? JSON.parse(text, (_key, value) => typeof value === "string" ? value.replace(/\p{Surrogate}/gu, "\ufffd") : value)
      : JSON.parse(text);
  } catch {
    throw new HttpInputError("The request body is not valid JSON.");
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new HttpInputError("The request body must be a JSON object.");
  }
  return body;
}

// Errors from ctx.runMutation and ctx.runQuery arrive with a prefix ("Uncaught Error: ..."), so match inside the text.
const KNOWN_FAILURES: Array<[RegExp, number, string]> = [
  [/Knowledge base not found/, 404, "Knowledge base not found"],
  [/Knowledge-base lifecycle job not found/, 404, "Lifecycle job not found"],
  [/Knowledge base is archived/, 409, "Knowledge base is archived"],
  [/kb-write-admission:/, 409, 'This knowledge base only accepts chunks that have a scope. Give every chunk a scope, or set the knowledge base\'s peerScopePolicy to "permissive".'],
  [/changed while this mutation was being run|OptimisticConcurrencyControlFailure|execution timed out|too many concurrent|ExpiredInQueue/i,
    503, "The server is busy with other requests. Try again in a few seconds."],
  [/InvalidCursor|Failed to parse cursor|invalid[ _]cursor/i, 400, "Invalid cursor. Use the cursor from the previous page, or none for the first page."],
];

/** The field a function's argument validator refused, if that is what the error says. The rest of it is internal. */
export const invalidArgumentField = (message: string): string | undefined =>
  message.includes("ArgumentValidationError")
    ? /Path: \.([\w.[\]]+)/.exec(message)?.[1] ?? /missing the required field `(\w+)`/.exec(message)?.[1] ?? "the request body"
    : undefined;

/** The answer for an error no handler dealt with. Unexpected ones are logged and reported without details. */
export function errorResponse(error: unknown): Response {
  if (error instanceof HttpInputError) return jsonError(error.message, error.status);
  const message = error instanceof Error ? error.message : String(error);
  const blocked = memoryBlockedReason(error);
  if (blocked) return jsonError(blocked, 400);
  if (message.includes(AGENT_STAMP_METADATA_ERROR)) return jsonError(AGENT_STAMP_METADATA_ERROR, 400);
  for (const [pattern, status, text] of KNOWN_FAILURES) {
    if (pattern.test(message)) return jsonError(text, status);
  }
  console.error("[http] request failed:", message);
  const field = invalidArgumentField(message);
  if (field) return jsonError(`Invalid value for ${field}`, 400);
  const answer = jsonError("Internal server error", 500);
  // A private server's owner reads the container log, which has no function logs. The gateway and the tool bridge
  // write this reason there. The gateway does not pass it on.
  if (process.env.CRYSTAL_BACKEND === "local") answer.headers.set(FAILURE_REASON_HEADER, failureReason(message));
  return answer;
}

export const FAILURE_REASON_HEADER = "x-memory-crystal-failure";

/** The first line of an error, in plain characters. */
const failureReason = (message: string): string =>
  message.split("\n")[0].replace(/[^\x20-\x7e]/g, "?").slice(0, 300);
