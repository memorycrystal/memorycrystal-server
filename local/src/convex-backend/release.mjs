import { ConvexBackendCacheError } from "./errors.mjs";

function deepFreeze(value) {
  if (value && typeof value === "object") {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

/** A pinned target: `[size, sha256]` of its release zip and of the binary inside it. */
function target(key, platform, arch, triple, [assetSize, assetSha256], [binarySize, binarySha256]) {
  return {
    key, platform, arch, ...(platform === "linux" && { libc: "glibc" }),
    asset: { name: `convex-local-backend-${triple}.zip`, size: assetSize, sha256: assetSha256 },
    binary: { name: `convex-local-backend${platform === "win32" ? ".exe" : ""}`, size: binarySize, sha256: binarySha256 },
  };
}

/**
 * The one Convex local backend release Memory Crystal installs (evaluated in ILL-1577).
 *
 * `asset.sha256` and `license.sha256` equal the `digest` GitHub publishes for each
 * release asset (public metadata, checked by scripts/check-convex-backend-release.mjs).
 * `binary.sha256` is the extracted executable inside that digest-verified zip.
 *
 * Linux x64 glibc is the platform the spike ran on; Linux arm64 glibc and macOS (Apple Silicon and Intel) were added in
 * ILL-1659 and Windows x64 in ILL-1661, each with GitHub's published asset digest and the hash of the binary extracted from that
 * verified zip. Add another target only the same way. Anything unlisted (Windows arm64, musl, FreeBSD, ...) is UNSUPPORTED_PLATFORM.
 */
export const CONVEX_BACKEND_RELEASE = deepFreeze({
  repository: "convex/convex-backend",
  version: "precompiled-2026-11-30-e48d3c8",
  license: {
    name: "LICENSE.md",
    spdx: "FSL-1.1-Apache-2.0",
    url: "https://github.com/convex/convex-backend/blob/main/LICENSE.md",
    size: 3756,
    sha256: "563cea54ba1ad9d2a1b36f4a62b1ebdc3e1dcfb8776a7afee06c99aad5294588",
  },
  targets: [
    {
      key: "linux-x64-gnu",
      platform: "linux",
      arch: "x64",
      libc: "glibc",
      asset: {
        name: "convex-local-backend-x86_64-unknown-linux-gnu.zip",
        size: 65180107,
        sha256: "ebae14bd0ab6a8086f12df77c47a9e66c2e4ab04470c77bc08aa97254a80d24c",
      },
      binary: {
        name: "convex-local-backend",
        size: 217926328,
        sha256: "98bc4792fde6378393cee09038fc1f12dddf2525e3907bdcebcdd6b69c4eda7d",
      },
    },
    target("linux-arm64-gnu", "linux", "arm64", "aarch64-unknown-linux-gnu", [63057458, "37b7f23aa3b79223e52f30034659b311132c9f48f2d4427725574ef0f95aa0f9"],
      [208884272, "edba4fff036d470f4a1f8c3608c81c0ace523eb7df6f889a0cd13fda438d2a41"]),
    target("darwin-arm64", "darwin", "arm64", "aarch64-apple-darwin", [56477564, "5a6f6d23d8d48b513ce416fdfec18aaea4e249395ef6bc3608c116101ea1252e"],
      [177496912, "090bec081a6affbebae10b13b4c3d344766fb1e3d7f16efe028f909e28d1812a"]),
    target("darwin-x64", "darwin", "x64", "x86_64-apple-darwin", [60454823, "b0e35a6f293dfd3ff8edbc4289a3bca905dd8cc1e0e62b1380d1ffb1b4113a22"],
      [191211312, "04416ff9daeb794222efcbaa9c443f93d549c359d954d139302c3cde8817fc99"]),
    target("win32-x64", "win32", "x64", "x86_64-pc-windows-msvc", [50904347, "55d28bcae3331f501cffc9253ec45872bebda4ae9304dc915c583c4a0cb4ec99"],
      [139833344, "fe2fe5800b2a884b162b31effe4d4c54c327049b65b5b87d44620c55f966b5b1"]),
  ],
});

/** Describes the running host. glibcVersion is null on musl and non-Linux hosts. */
export function detectHost() {
  let glibcVersion = null;
  if (process.platform === "linux") {
    glibcVersion = process.report?.getReport?.()?.header?.glibcVersionRuntime ?? null;
  }
  return { platform: process.platform, arch: process.arch, glibcVersion };
}

/** Returns the pinned target for this host, or throws UNSUPPORTED_PLATFORM. */
export function resolveTarget(release, host) {
  const target = release.targets.find(
    (candidate) =>
      candidate.platform === host.platform &&
      candidate.arch === host.arch &&
      (candidate.libc !== "glibc" || Boolean(host.glibcVersion)),
  );
  if (target) return target;
  const libc = host.platform === "linux" ? (host.glibcVersion ? " (glibc)" : " (no glibc)") : "";
  const supported = release.targets.map((t) => `${t.platform}-${t.arch}${t.libc ? ` (${t.libc})` : ""}`);
  throw new ConvexBackendCacheError(
    "UNSUPPORTED_PLATFORM",
    `The local Convex backend is not available for ${host.platform}-${host.arch}${libc}. ` +
      `Supported: ${supported.join(", ")}.`,
  );
}

export function releaseAssetUrl(release, assetName) {
  return (
    `https://github.com/${release.repository}/releases/download/` +
    `${encodeURIComponent(release.version)}/${encodeURIComponent(assetName)}`
  );
}

/** Short notice for the CLI to print before installing. */
export function licenseNotice(release = CONVEX_BACKEND_RELEASE) {
  return (
    `Memory Crystal Local downloads Convex's local backend (${release.version}) from the official ` +
    `${release.repository} GitHub release. It is source-available software under the ` +
    `${release.license.spdx} licence, not open source: ${release.license.url}. ` +
    `A verified copy of the licence is kept next to the binary.`
  );
}

/** Compares the pins with GitHub's public release metadata. Returns a list of problems. */
export function compareReleaseMetadata(release, metadata) {
  const problems = [];
  if (metadata?.tag_name !== release.version) {
    problems.push(`tag is ${JSON.stringify(metadata?.tag_name)}, expected ${release.version}`);
  }
  const assets = Array.isArray(metadata?.assets) ? metadata.assets : [];
  const pinned = [release.license, ...release.targets.map((target) => target.asset)];
  for (const pin of pinned) {
    const asset = assets.find((candidate) => candidate?.name === pin.name);
    if (!asset) {
      problems.push(`${pin.name}: missing from the release`);
      continue;
    }
    if (asset.size !== pin.size) problems.push(`${pin.name}: size ${asset.size}, pinned ${pin.size}`);
    if (asset.digest !== `sha256:${pin.sha256}`) {
      problems.push(`${pin.name}: digest ${asset.digest ?? "absent"}, pinned sha256:${pin.sha256}`);
    }
    if (asset.browser_download_url !== releaseAssetUrl(release, pin.name)) {
      problems.push(`${pin.name}: download URL ${asset.browser_download_url}`);
    }
  }
  return problems;
}

export async function fetchReleaseMetadata(release = CONVEX_BACKEND_RELEASE, fetchImpl = globalThis.fetch) {
  const url = `https://api.github.com/repos/${release.repository}/releases/tags/${encodeURIComponent(release.version)}`;
  const response = await fetchImpl(url, {
    headers: { accept: "application/vnd.github+json", "user-agent": "memorycrystal-pin-check" },
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) throw new Error(`GitHub release metadata: HTTP ${response.status}`);
  return response.json();
}
