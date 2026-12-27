// Build step: downloads the embedding model named by the pinned manifest into Ollama's own folder layout, checking every hash.
//   node fetch.mjs <models dir>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const MANIFEST_SHA256 = "0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f"; // the digest Ollama reports for this model
const REGISTRY = "https://registry.ollama.ai/v2/library/nomic-embed-text/blobs";
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const models = process.argv[2];
if (!models) throw new Error("usage: node fetch.mjs <models dir>");
const manifest = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "nomic-embed-text.manifest.json"));
if (sha256(manifest) !== MANIFEST_SHA256) throw new Error("The model manifest was changed");
const { config, layers } = JSON.parse(manifest);

mkdirSync(join(models, "blobs"), { recursive: true });
await Promise.all([config, ...layers].map(async ({ digest, size }) => {
  const response = await fetch(`${REGISTRY}/${digest}`);
  if (!response.ok) throw new Error(`${digest}: HTTP ${response.status}`);
  const data = Buffer.from(await response.arrayBuffer());
  if (data.length !== size || `sha256:${sha256(data)}` !== digest) throw new Error(`${digest}: wrong content`);
  writeFileSync(join(models, "blobs", digest.replace(":", "-")), data);
}));
const target = join(models, "manifests/registry.ollama.ai/library/nomic-embed-text/latest");
mkdirSync(dirname(target), { recursive: true });
writeFileSync(target, manifest);
