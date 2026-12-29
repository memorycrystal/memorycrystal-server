// A mutation that keeps losing to other writes of the same rows fails after
// Convex's own retries. Nothing of it was stored, so an action may run it again.

import { httpAction, type ActionCtx } from "../_generated/server";
import { errorResponse } from "./httpErrors";

const ATTEMPTS = 8;
const BASE_DELAY_MS = 40;
const MAX_DELAY_MS = 1_000;

/** True for the error Convex raises when concurrent writes kept a mutation from committing. */
export function isWriteConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("changed while this mutation was being run") ||
    message.includes("Documents read from or written to") ||
    message.includes("OptimisticConcurrencyControlFailure");
}

/** Runs `mutate`, again after a growing, jittered wait while it only fails on a write conflict. */
export async function retryWriteConflicts<T>(mutate: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await mutate();
    } catch (error) {
      if (attempt === ATTEMPTS || !isWriteConflict(error)) throw error;
      const delay = Math.min(MAX_DELAY_MS, BASE_DELAY_MS * 2 ** (attempt - 1));
      // Jitter: requests that lost to each other must not all come back at once.
      await new Promise((resolve) => setTimeout(resolve, delay * (0.5 + Math.random() / 2)));
    }
  }
}

/** The same action ctx, with every `runMutation` retried on a write conflict. */
export function withWriteConflictRetries<Ctx extends { runMutation: (...args: any[]) => Promise<any> }>(ctx: Ctx): Ctx {
  return Object.create(ctx, {
    runMutation: { value: (...args: any[]) => retryWriteConflicts(() => ctx.runMutation(...args)) },
  });
}

/** An HTTP action whose mutations survive writes that arrive at the same time, and whose errors stay readable. */
export function conflictRetryingHttpAction(handler: (ctx: ActionCtx, request: Request) => Promise<Response>) {
  return httpAction(async (ctx, request) => {
    try {
      return await handler(withWriteConflictRetries(ctx), request);
    } catch (error) {
      return errorResponse(error);
    }
  });
}
