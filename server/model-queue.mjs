// The embedding model works on one text at a time and answers in order of arrival. After a burst of saves a recall would wait for
// every text saved before it. This small loopback server stands in front of the model and lets search queries go first.
import { createServer, request } from "node:http";

/** The words each supported model wants in front of a search query (convex/crystal/localEmbeddings.ts). Memories never start with them. */
const QUERY_INPUT = /^(?:task: search result \| query: |search_query: )/;
const MAX_BODY_BYTES = 8 * 1024 * 1024;

function isQuery(body) {
  try { return QUERY_INPUT.test([JSON.parse(body).input].flat()[0]); } catch { return false; }
}

/** `target` is the model server's port on this machine. */
export function createModelQueue({ target }) {
  const queries = [];
  const texts = [];
  let busy = false;

  /** Passes one request on. Resolves when the answer has ended or either side is gone, and never rejects. */
  const forward = (req, res, body) => new Promise((resolve) => {
    if (res.destroyed) return resolve();
    const upstream = request({ host: "127.0.0.1", port: target, method: req.method, path: req.url, headers: { ...req.headers, connection: "close" } }, (answer) => {
      res.writeHead(answer.statusCode, answer.headers);
      answer.pipe(res);
    });
    upstream.once("error", () => {
      if (res.headersSent) res.destroy(); else if (!res.destroyed) res.writeHead(502).end();
    });
    res.once("close", () => { upstream.destroy(); resolve(); });
    upstream.end(body);
  });

  async function work() {
    if (busy) return;
    busy = true;
    for (let next; (next = queries.shift() ?? texts.shift()); ) await next();
    busy = false;
  }

  return createServer((req, res) => {
    const chunks = [];
    let size = 0;
    req.on("error", () => {});
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size <= MAX_BODY_BYTES) chunks.push(chunk); else if (!res.headersSent) { res.writeHead(413, { connection: "close" }).end(); }
    });
    req.on("end", () => {
      if (size > MAX_BODY_BYTES) return;
      const body = Buffer.concat(chunks);
      if (req.method !== "POST") return void forward(req, res, body); // reading the model's name costs nothing
      (isQuery(body) ? queries : texts).push(() => forward(req, res, body));
      work();
    });
  });
}
