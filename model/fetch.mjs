// Build step: downloads the embedding models named by the pinned manifests into Ollama's own folder layout, checking every hash.
//   node fetch.mjs <models dir>
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

/** `sha256` is the manifest's own hash: the digest Ollama reports for the model. */
const MODELS = [
  // New servers use this one.
  { name: "embeddinggemma", tag: "300m-qat-q8_0", sha256: "e84a7acc23943b7a589852cf6da122f0b925631b7884f297a001303dff54ffe6" },
  // Servers created before it keep this one: their stored memories can only be compared with the model that embedded them.
  { name: "nomic-embed-text", tag: "latest", sha256: "0a109f422b47e3a30ba2b10eca18548e944e8a23073ee3f3e947efcf3c45e59f" },
];
const sha256 = (data) => createHash("sha256").update(data).digest("hex");

const models = process.argv[2];
if (!models) throw new Error("usage: node fetch.mjs <models dir>");
mkdirSync(join(models, "blobs"), { recursive: true });

for (const { name, tag, sha256: expected } of MODELS) {
  const manifest = readFileSync(join(dirname(fileURLToPath(import.meta.url)), `${name}.manifest.json`));
  if (sha256(manifest) !== expected) throw new Error(`The ${name} manifest was changed`);
  const { config, layers } = JSON.parse(manifest);
  await Promise.all([config, ...layers].map(async ({ digest, size }) => {
    const response = await fetch(`https://registry.ollama.ai/v2/library/${name}/blobs/${digest}`);
    if (!response.ok) throw new Error(`${name} ${digest}: HTTP ${response.status}`);
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length !== size || `sha256:${sha256(data)}` !== digest) throw new Error(`${name} ${digest}: wrong content`);
    writeFileSync(join(models, "blobs", digest.replace(":", "-")), data);
  }));
  const target = join(models, "manifests/registry.ollama.ai/library", name, tag);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, manifest);
}
