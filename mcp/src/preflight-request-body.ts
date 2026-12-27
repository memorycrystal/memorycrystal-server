export type PreflightRecallRequestInput = {
  action: string;
  limit?: number;
  channel?: string;
  sessionKey?: string;
  agentId?: string;
  projectId?: string;
  repoSlug?: string;
};

export function buildPreflightRecallRequest(input: PreflightRecallRequestInput) {
  return {
    query: input.action,
    mode: "preflight",
    limit: input.limit ?? 10,
    channel: input.channel,
    sessionKey: input.sessionKey,
    agentId: input.agentId,
    projectId: input.projectId,
    repoSlug: input.repoSlug,
  };
}
