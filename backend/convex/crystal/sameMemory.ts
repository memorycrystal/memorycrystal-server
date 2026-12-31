const LEADING_INDENT = /^[^\S\n]*/u;

function comparable(value: string): string {
  const lines = value.normalize("NFC").replace(/\r\n/g, "\n").split("\n").map((line) => line.replace(/\s+$/u, ""));
  while (lines.length > 0 && !lines[0]) lines.shift();
  while (lines.length > 0 && !lines[lines.length - 1]) lines.pop();
  const indents = lines.filter(Boolean).map((line) => LEADING_INDENT.exec(line)![0]);
  let shared = indents[0] ?? "";
  for (const indent of indents) while (!indent.startsWith(shared)) shared = shared.slice(0, -1);
  return lines
    .map((line) => {
      const rest = line.slice(shared.length);
      const indent = LEADING_INDENT.exec(rest)![0];
      return indent + rest.slice(indent.length).replace(/ {2,}/g, " ");
    })
    .join("\n")
    .replace(/(?<!\.)\.$/, "");
}

export type MemoryText = { title?: string | null; text: string };

export function isSameMemory(newer: MemoryText, existing: MemoryText): boolean {
  if (comparable(newer.text) !== comparable(existing.text)) return false;
  return newer.title === undefined || comparable(newer.title ?? "") === comparable(existing.title ?? "");
}
