const LOOPBACK = /^http:\/\/127\.0\.0\.1:\d{2,5}$/;
const LIMIT_MESSAGE = /^memory_crystal_limit:(\d{13})$/;

export const LOCAL_EXTRACTION_CREDENTIAL = Object.freeze({
  apiKey: "memory-crystal-local-proxy",
  keyPrefix: null,
  keyLast4: null,
  source: "personal" as const,
});

export function localExtractionBase(env: Record<string, string | undefined> = process.env): string | null {
  const url = env.CRYSTAL_LOCAL_EXTRACTION_URL;
  return env.CRYSTAL_BACKEND === "local" && url !== undefined && LOOPBACK.test(url) ? url : null;
}

export function extractionEndpoint(): string {
  const base = localExtractionBase();
  return base ? `${base}/api/v1/chat/completions` : "https://openrouter.ai/api/v1/chat/completions";
}

export function localLimitRetryAt(result: { ok: boolean; status: number; errorMessage?: string | null }): number | null {
  if (result.ok || result.status !== 429 || !localExtractionBase()) return null;
  const match = LIMIT_MESSAGE.exec(result.errorMessage ?? "");
  return match ? Number(match[1]) : null;
}
