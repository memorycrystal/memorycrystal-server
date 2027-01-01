import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";

const OPENROUTER = "https://openrouter.ai/api/v1/chat/completions";
const PATH = "/api/v1/chat/completions";
const MAX_BODY_BYTES = 1024 * 1024;
const MAX_ANSWER_BYTES = 4 * 1024 * 1024;
const UPSTREAM_DEADLINE_MS = 55_000;
const BUSY_RETRY_MS = 60_000;
export const CONCURRENT_CALLS = 2;
export const DEFAULT_DAILY_LIMIT = 200;
const PROBLEMS = {
  key: "the provider refused the key",
  credit: "the provider account has no credit left",
  rate: "the provider is limiting requests",
  request: "the provider refused the request",
  down: "the provider is not answering",
  empty: "the provider sent an answer with no memories in it",
  count: "the server could not save its daily call count",
  unreadable: "the server could not read its daily call count",
};

const nextUtcMidnight = (time) => {
  const date = new Date(time);
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate() + 1);
};

const STORES = new Set(["episodic", "semantic", "procedural", "prospective"]);
const CATEGORIES = new Set(["decision", "lesson", "person", "rule", "event", "fact", "goal", "skill", "workflow", "conversation"]);
const usable = (memory) => String(memory?.title ?? "").trim() && String(memory?.content ?? "").trim()
  && STORES.has(String(memory?.store ?? "semantic")) && CATEGORIES.has(String(memory?.category ?? "fact"));

function hasMemories(content) {
  try {
    const parsed = JSON.parse(content.replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```$/i, "").trim());
    const memories = Array.isArray(parsed) ? parsed : parsed?.memories;
    return Array.isArray(memories) && memories.every(usable);
  } catch {
    return false;
  }
}

function problemOf(status, text) {
  let payload = null;
  try { payload = JSON.parse(text); } catch { payload = null; }
  const code = status >= 200 && status < 300 && Number.isFinite(Number(payload?.error?.code)) ? Number(payload.error.code) : status;
  if (code >= 200 && code < 300 && !payload?.error) {
    const choice = payload?.choices?.[0];
    const content = choice?.message?.content;
    return choice?.finish_reason !== "length" && !choice?.message?.refusal && typeof content === "string" && hasMemories(content) ? null : PROBLEMS.empty;
  }
  if (code === 401 || code === 403) return PROBLEMS.key;
  if (code === 402) return PROBLEMS.credit;
  if (code === 429) return PROBLEMS.rate;
  return code >= 400 && code < 500 ? PROBLEMS.request : PROBLEMS.down;
}

export function createProviderProxy({ apiKey, dailyLimit = DEFAULT_DAILY_LIMIT, upstream = OPENROUTER, deadlineMs = UPSTREAM_DEADLINE_MS, usageFile = null, now = Date.now, log = () => {} }) {
  const target = new URL(upstream);
  const send = target.protocol === "https:" ? httpsRequest : httpRequest;
  let active = 0;
  let resetAt = nextUtcMidnight(now());
  let used = 0;
  let problem = null;
  if (usageFile) {
    try {
      const saved = JSON.parse(readFileSync(usageFile, "utf8"));
      if (saved?.resetAt === resetAt) {
        if (!Number.isSafeInteger(saved.used) || saved.used < 0) throw new Error("bad count");
        used = saved.used;
      }
    } catch (error) {
      if (error.code !== "ENOENT") {
        used = dailyLimit;
        problem = PROBLEMS.unreadable;
        log(`Automatic memories are failing: ${problem}`);
      }
    }
  }
  const count = (next) => {
    if (usageFile) {
      writeFileSync(`${usageFile}.tmp`, JSON.stringify({ resetAt, used: next }));
      renameSync(`${usageFile}.tmp`, usageFile);
    }
    used = next;
  };
  const noted = (next) => {
    if (next !== problem) log(next ? `Automatic memories are failing: ${next}` : "Automatic memories are working");
    problem = next;
  };

  const server = createServer((req, res) => {
    const reply = (status, message) => {
      const text = JSON.stringify({ error: { message } });
      res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
      res.end(text);
    };
    req.on("error", () => {});
    if (req.method !== "POST" || req.url !== PATH) {
      req.resume();
      return reply(404, "Not found");
    }
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk);
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) return reply(413, "Request body is too large");
      const time = now();
      if (time >= resetAt) {
        resetAt = nextUtcMidnight(time);
        used = 0;
      }
      if (used >= dailyLimit) return reply(429, `memory_crystal_limit:${resetAt}`);
      if (active >= CONCURRENT_CALLS) return reply(429, `memory_crystal_limit:${time + BUSY_RETRY_MS}`);
      try {
        count(used + 1);
      } catch {
        noted(PROBLEMS.count);
        return reply(503, "Could not record the call count");
      }
      active += 1;
      let settled = false;
      const settle = (next) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadline);
        active -= 1;
        noted(next);
      };
      const body = Buffer.concat(chunks);
      const out = send({
        protocol: target.protocol, hostname: target.hostname, port: target.port || undefined, path: target.pathname, method: "POST",
        headers: {
          "content-type": "application/json", "content-length": body.length, authorization: `Bearer ${apiKey}`,
          "http-referer": "https://memorycrystal.ai", "x-title": "Memory Crystal",
        },
      });
      const fail = () => {
        settle(PROBLEMS.down);
        if (res.destroyed) return;
        if (!res.headersSent) reply(502, "The provider did not answer");
        else res.destroy();
      };
      const deadline = setTimeout(() => out.destroy(new Error("timeout")), deadlineMs);
      out.on("error", fail);
      out.on("response", (answer) => {
        const parts = [];
        let length = 0;
        answer.on("data", (chunk) => {
          length += chunk.length;
          if (length > MAX_ANSWER_BYTES) return out.destroy(new Error("answer too large"));
          parts.push(chunk);
        });
        answer.on("error", () => {});
        answer.on("close", () => { if (!answer.complete || length > MAX_ANSWER_BYTES) fail(); });
        answer.on("end", () => {
          if (length > MAX_ANSWER_BYTES) return;
          const text = Buffer.concat(parts).toString("utf8").split(apiKey).join("[redacted]");
          settle(problemOf(answer.statusCode, text));
          res.writeHead(answer.statusCode, { "content-type": "application/json", "content-length": Buffer.byteLength(text), connection: "close" });
          res.end(text);
        });
      });
      res.on("close", () => {
        if (res.writableFinished) return;
        settle(problem);
        out.destroy(new Error("caller left"));
      });
      out.end(body);
    });
  });

  const status = () => {
    if (problem) return { state: "failing", note: problem };
    if (used >= dailyLimit && now() < resetAt) return { state: "on", note: `the daily limit of ${dailyLimit} calls is reached; extraction continues after midnight UTC` };
    return { state: "on", note: null };
  };
  return { server, status };
}
