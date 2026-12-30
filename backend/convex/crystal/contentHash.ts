export const normalizeContentForHash = (value: string): string =>
  value
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+/g, " ")
    .replace(/\n /g, "\n")
    .replace(/ \n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

export const buildMessageHashInput = (args: {
  role: "user" | "assistant" | "system";
  content: string;
}): string => `${args.role}\n${normalizeContentForHash(args.content).toLowerCase()}`;

export const buildMessageDedupeScopeInput = (args: {
  userId: string;
  role: "user" | "assistant" | "system";
  contentHash: string;
  channel?: string;
  sessionKey?: string;
  turnId?: string;
  turnMessageIndex?: number;
}): string => {
  const turnScope = args.turnId
    ? `turn:${args.turnId}:${args.turnMessageIndex ?? -1}`
    : args.sessionKey && args.turnMessageIndex !== undefined
      ? `session-turn:${args.turnMessageIndex}`
      : "near-time";

  return [
    args.userId,
    args.role,
    args.contentHash,
    args.channel ?? "",
    args.sessionKey ?? "",
    turnScope,
  ].join("\u001f");
};

const LEADING_INDENT = /^[ \t]*/;

/**
 * The lines of a text without trailing spaces, with the indentation that every line shares taken off. Null when no line is
 * indented further than another: then indentation says nothing about structure, and the text keeps the hash it always had.
 */
export function relativeIndentLines(value: string): string[] | null {
  const lines = value.replace(/\r\n/g, "\n").split("\n").map((line) => line.replace(/[ \t]+$/, ""));
  const indents = lines.filter(Boolean).map((line) => LEADING_INDENT.exec(line)![0]);
  if (indents.length === 0) return null;
  let shared = indents[0];
  for (const indent of indents) while (!indent.startsWith(shared)) shared = shared.slice(0, -1);
  if (indents.every((indent) => indent === shared)) return null;
  return lines.map((line) => {
    const rest = line.slice(shared.length);
    const indent = LEADING_INDENT.exec(rest)![0];
    return indent + rest.slice(indent.length).replace(/[ \t]+/g, " ");
  });
}

/**
 * Memories keep the indentation of each line relative to the others: in YAML, Python or a nested list it is structure, and
 * two texts that differ in it are two memories. Messages still ignore it (normalizeContentForHash).
 */
export const normalizeMemoryContentForHash = (value: string): string => {
  const lines = relativeIndentLines(value);
  const text = lines
    ? lines.join("\n").replace(/\n{3,}/g, "\n\n").replace(/^\n+/, "").trimEnd()
    : normalizeContentForHash(value);
  return text.toLowerCase();
};

export const buildMemoryHashInput = (args: {
  store: string;
  category: string;
  content: string;
}): string => `${args.store}\n${args.category}\n${normalizeMemoryContentForHash(args.content)}`;
