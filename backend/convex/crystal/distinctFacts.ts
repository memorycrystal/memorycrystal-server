/**
 * Near-duplicate vectors do not prove that two texts state the same fact. "Keep backups for 30 days" and "Keep backups
 * for 60 days" score up to 0.999, and so do pairs that differ by one name, one weekday or one "never", in any language.
 * Before a merge archives the newer text, these rules check that both say the same thing in the same words. A wrong
 * "distinct" only keeps two similar memories; a wrong "same" loses a fact, so every rule leans towards keeping both.
 */

import { relativeIndentLines } from "./contentHash";

/** Words that carry no fact of their own. "A" does (hepatitis A), and so do tense, modality and pronouns. */
const FILLER = new Set(["the", "is", "are", "be", "do", "does", "that", "also", "please"]);

/** English spellings of one meaning. Everything else must match word for word. */
const SAME_WORD = new Map<string, string>([
  ...["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
    .map((word, value) => [word, String(value)] as const),
]);

/**
 * Words with inner punctuation (8.5, 10:30, v1.2.3, PR-412), decimals such as .5, a feet or inch mark after a number, and
 * every other mark by itself: "> 90" is not "< 90". Only full stops, commas, colons, semicolons, quotes, parentheses and a
 * closing exclamation mark say nothing.
 */
const TOKEN = /(?<![\p{L}\p{N}])\.\p{N}+|[\p{L}\p{N}\p{M}]+(?:[.,:/_'-][\p{L}\p{N}\p{M}]+)*|(?<=\p{N})["']|!(?=[\p{L}\p{N}=])|\.{2,}(?=[\p{L}\p{N}])|[^\s\p{L}\p{N}.,;:!"'()“”„«»‹›‘‚…¿¡]/gu;

/**
 * `title` compares ordinary words without their case: titles are often in title case. In a text, "Polish" and "polish"
 * or "Makefile" and "makefile" are different words; only the capital that starts a sentence says nothing.
 */
function tokensOf(text: string, kind: "title" | "text" = "text"): string[] {
  const tokens: string[] = [];
  let end = 0;
  let startsSentence = true;
  const normalized = text.normalize("NFC").replace(/[’`]/g, "'")
    .replace(/\bcan(?:'t| not)\b/gi, "cannot").replace(/n't\b/gi, " not");
  for (const { 0: raw, index } of normalized.matchAll(TOKEN)) {
    const lower = raw.toLowerCase();
    if (/[.!?:;\n]/.test(normalized.slice(end, index))) startsSentence = true;
    end = index + raw.length;
    const word = /^[\p{L}\p{N}]/u.test(raw);
    const plain = kind === "title" || (startsSentence && raw.slice(1) === lower.slice(1)) ? lower : raw;
    if (word) startsSentence = false;
    // "1,200" and "1200" are the same number.
    if (/^\p{N}/u.test(raw)) tokens.push(raw.replace(/(?<=\d),(?=\d{3}(?!\d))/g, ""));
    else if (raw === "NOT" || raw === "NEVER") tokens.push(lower);
    // The case of a code, a flag letter, a file name, a camelCase name or an abbreviation is part of it, wherever it
    // stands: `-p` and `-P`, "Reports.csv" and "reports.csv", "IT" and "it".
    else if (/[\p{N}_./:]|^\p{L}$|\p{Ll}\p{Lu}|^\p{Lu}{2,}$/u.test(raw)) tokens.push(raw);
    else if (!FILLER.has(lower)) tokens.push(SAME_WORD.get(lower) ?? plain);
  }
  return tokens;
}

export type FactText = { title?: string | null; text: string };

/**
 * The indentation of each line and how many words it holds, or "" when no line is indented further than another. In YAML,
 * Python or a nested list the same words under other indentation have another structure.
 */
export function indentShape(text: string): string {
  const lines = relativeIndentLines(text);
  if (!lines) return "";
  return lines.filter(Boolean).map((line) => `${/^[ \t]*/.exec(line)![0]}${tokensOf(line).length}`).join("\n");
}

/** True when the words that both lists have come in the same order. */
function sharedInOrder(words: string[], others: string[]): boolean {
  let position = 0;
  for (const word of words.filter((word) => others.includes(word))) {
    position = others.indexOf(word, position) + 1;
    if (position === 0) return false;
  }
  return true;
}

/**
 * True unless both texts say the same words in the same order, apart from filler, a capital at the start of a sentence and
 * closing punctuation, and the
 * newer title names nothing that the existing memory lacks. A word that only the existing text has also counts: without
 * "proposed", "rarely" or "until noon" the newer text says something else, and no list of such words is complete.
 */
export function statesDistinctFact(newer: FactText, existing: FactText): boolean {
  const text = tokensOf(existing.text);
  const newerText = tokensOf(newer.text);
  if (newerText.length !== text.length || newerText.some((token, index) => token !== text[index])) return true;
  if (indentShape(newer.text) !== indentShape(existing.text)) return true;
  const title = tokensOf(existing.title ?? "", "title");
  const newerTitle = tokensOf(newer.title ?? "", "title");
  const known = new Set([...title, ...tokensOf(existing.text, "title")]);
  return newerTitle.some((token) => !known.has(token)) || !sharedInOrder(newerTitle, title);
}
