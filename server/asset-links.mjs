import { createHmac, timingSafeEqual } from "node:crypto";

export const ASSET_READ_PATH = /^\/api\/assets\/[A-Za-z0-9_-]+\/read$/;
const SIGNED = /^(\/api\/assets\/[A-Za-z0-9_-]+\/read\?[^#]*)&sig=([A-Za-z0-9_-]{43})$/;
const MIME = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,126}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,126}$/;
const INLINE = /^(?:image\/(?:png|jpeg|gif|webp|avif)|audio\/[^/]+|video\/[^/]+|text\/plain)$/;
const PASSED = ["content-length", "content-range", "accept-ranges", "etag", "last-modified"];

export function assetLinks(apiKey) {
  const mac = (token, url) => {
    const key = createHmac("sha256", apiKey).update(`memory-crystal asset link\0${token}`).digest();
    return createHmac("sha256", key).update(url).digest("base64url");
  };
  return {
    sign: (token, url) => `${url}&sig=${mac(token, url)}`,
    check(token, url, now = Date.now()) {
      const match = SIGNED.exec(url);
      if (!match || !timingSafeEqual(Buffer.from(match[2]), Buffer.from(mac(token, match[1])))) return { status: "invalid" };
      const expires = new URLSearchParams(match[1].split("?")[1]).getAll("expiresAt");
      if (expires.length !== 1 || !/^\d{1,15}$/.test(expires[0])) return { status: "invalid" };
      return Number(expires[0]) <= now ? { status: "expired" } : { status: "valid", path: match[1] };
    },
  };
}

export const hasSignature = (url) => new URLSearchParams(url.split("?")[1] ?? "").has("sig");

export function storagePath(location, port) {
  let url;
  try { url = new URL(location); } catch { return null; }
  return url.origin === `http://127.0.0.1:${port}` && /^\/api\/storage\/[A-Za-z0-9_.~-]+$/.test(url.pathname) ? url.pathname + url.search : null;
}

export function fileHeaders(stored) {
  const [essence = "", ...parameters] = String(stored["content-type"] ?? "").toLowerCase().split(";").map((part) => part.trim());
  const type = MIME.test(essence) ? essence : "application/octet-stream";
  const charset = /^text\//.test(type) && parameters.find((part) => /^charset=[a-z0-9_.:-]{1,40}$/.test(part));
  const headers = {
    "content-type": charset ? `${type}; ${charset}` : type,
    "content-disposition": INLINE.test(type) ? "inline" : "attachment",
    "content-security-policy": "default-src 'none'; sandbox",
    "cross-origin-resource-policy": "same-origin",
    "referrer-policy": "no-referrer",
  };
  for (const name of PASSED) if (stored[name] !== undefined) headers[name] = stored[name];
  return headers;
}
