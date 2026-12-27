/**
 * Hosted MCP prebuild + compiler wrapper. Self-contained inside this package so a
 * Railway build rooted at packages/mcp-server can run it. The committed
 * src/buildInfo.generated.ts placeholder is restored even when compilation fails.
 */
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Commit env vars set by hosting platforms when the build has no .git directory.
const COMMIT_ENV_VARS = ["RAILWAY_GIT_COMMIT_SHA", "SOURCE_COMMIT", "GIT_COMMIT_SHA"];

export function hostedBuildInfo({ cwd, run = spawnSync, env = process.env, now = Date.now() }) {
  const status = run("git", ["status", "--porcelain"], { cwd, encoding: "utf8" });
  const head = run("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" });
  const builtAt = new Date(now).toISOString();
  if (status.status === 0 && head.status === 0 && head.stdout?.trim()) {
    return { commit: head.stdout.trim(), dirty: Boolean(status.stdout.trim()), builtAt, source: "generated" };
  }
  const envCommit = COMMIT_ENV_VARS.map((name) => env[name]?.trim()).find(Boolean);
  if (envCommit) return { commit: envCommit, dirty: false, builtAt, source: "generated" };
  return { commit: "unknown", dirty: false, builtAt, source: "unknown" };
}

/** Module text with the placeholder's widened types, so any stamped value type-checks. */
export function renderBuildInfoModule(info) {
  return [
    "// Generated for this build; restored after compilation.",
    "export const SERVER_BUILD_INFO = {",
    `  commit: ${JSON.stringify(info.commit)},`,
    `  dirty: ${info.dirty === true} as boolean,`,
    `  builtAt: ${JSON.stringify(info.builtAt ?? null)} as string | null,`,
    `  source: ${JSON.stringify(info.source === "generated" ? "generated" : "unknown")} as "unknown" | "generated",`,
    "};",
    "",
  ].join("\n");
}

export function prepareHostedBuild({ cwd, run, env, now }) {
  const info = hostedBuildInfo({ cwd, run, env, now });
  mkdirSync(resolve(cwd, "dist"), { recursive: true });
  writeFileSync(resolve(cwd, "dist/build-info.json"), JSON.stringify(info));
  return info;
}

export function compileHostedBuild({ cwd, run = spawnSync }) {
  const modulePath = resolve(cwd, "src/buildInfo.generated.ts");
  const original = readFileSync(modulePath);
  const info = JSON.parse(readFileSync(resolve(cwd, "dist/build-info.json"), "utf8"));
  try {
    writeFileSync(modulePath, renderBuildInfoModule(info));
    const result = run("tsc", ["-p", "tsconfig.json"], { cwd, stdio: "inherit" });
    if (result.error) throw result.error;
    return result.status ?? 1;
  } finally {
    writeFileSync(modulePath, original);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv[2] === "prebuild") prepareHostedBuild({ cwd: process.cwd() });
  else process.exitCode = compileHostedBuild({ cwd: process.cwd() });
}
