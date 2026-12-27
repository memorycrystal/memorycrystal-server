import { SERVER_BUILD_INFO } from "./buildInfo.generated.js";

export type ServerBuildIdentity = {
  commit: string;
  dirty: boolean;
  builtAt: string | null;
  source: "generated" | "unknown";
};

export function currentServerBuild(): ServerBuildIdentity {
  const commit = typeof SERVER_BUILD_INFO.commit === "string" ? SERVER_BUILD_INFO.commit.trim() : "";
  if (SERVER_BUILD_INFO.source === "generated" && commit && commit !== "unknown") {
    return {
      commit,
      dirty: SERVER_BUILD_INFO.dirty === true,
      builtAt: typeof SERVER_BUILD_INFO.builtAt === "string" ? SERVER_BUILD_INFO.builtAt : null,
      source: "generated",
    };
  }
  return { commit: "unknown", dirty: false, builtAt: null, source: "unknown" };
}

/** Additive health field. Does not replace the Convex `build` object. */
export function mergeHealthServerBuild(payload: unknown): unknown {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return payload;
  return { ...(payload as Record<string, unknown>), serverBuild: currentServerBuild() };
}
