/**
 * The part of the wake briefing that tells the assistant how to use its memory. A hosted deployment sets neither variable
 * and keeps its text, unless the MCP server says the client asked for hybrid mode (?tool_mode=hybrid). A private server sets both: no plugin records the conversation there, and in hybrid mode the client
 * sees only some tools by name and reaches the others through `execute`.
 */
const HYBRID_LISTED = new Set(["crystal_recall", "crystal_remember"]);

const TOOL_LINES: ReadonlyArray<readonly [tool: string, use: string]> = [
  ["crystal_recall", "search your memory when the user references past events, decisions, or asks 'do you remember'"],
  ["crystal_remember", "save important decisions, lessons, facts, goals, or anything worth keeping"],
  ["crystal_checkpoint", "create a manual memory checkpoint only when the user explicitly asks for a checkpoint or backup"],
  ["crystal_what_do_i_know", "summarize what you know about a topic"],
  ["crystal_why_did_we", "explain the reasoning behind past decisions"],
  ["crystal_preflight", "run before any config change, API write, file delete, or external send"],
];

const executeMethod = (tool: string) =>
  `crystal.${tool.slice("crystal_".length).replace(/_([a-z])/g, (_, letter: string) => letter.toUpperCase())}`;

export function wakeGuideLines(env: Record<string, string | undefined> = process.env, requested?: unknown): string[] {
  const asked = typeof requested === "string" ? requested.trim().toLowerCase() : undefined;
  const mode = asked === "hybrid" || asked === "classic" ? asked : env.CRYSTAL_TOOL_MODE?.trim().toLowerCase();
  const hybrid = mode === "hybrid";
  const captured = env.CRYSTAL_AUTOMATIC_CAPTURE !== "off";
  return [
    "You have access to persistent memory tools. Use them proactively:",
    ...TOOL_LINES.map(([tool, use]) =>
      `- **${!hybrid || HYBRID_LISTED.has(tool) ? tool : `${executeMethod(tool)} (through execute)`}** — ${use}`),
    'In normal client-facing replies, refer to this system as "memory" rather than "Memory Crystal" or "Crystal" unless the user is asking a technical, admin, debug, install, billing, or backend question.',
    `${captured
      ? "Memory is automatically captured each turn."
      : "Nothing is kept unless you save it: this server does not record the conversation by itself."} Save clear durable memories without asking first. Ask before saving only when the memory is ambiguous, sensitive, private, or consent-dependent.`,
  ];
}
