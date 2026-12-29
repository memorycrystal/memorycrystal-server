/**
 * Near-duplicate vectors do not prove that two texts state the same fact. "Keep backups for 30 days" and "Keep backups
 * for 60 days" score up to 0.999, and so do pairs that differ by one name, one weekday or one "never", in any language.
 * Before a merge archives the newer text, these rules check that nothing in it would be lost: every word of it, in the
 * same order, must already be in the older memory. A wrong "distinct" only keeps two similar memories; a wrong "same"
 * loses a fact, so every rule leans towards keeping both.
 */

/** Words that carry no fact of their own. Tense, modality and pronouns do, so they are not here. */
const FILLER = new Set(["a", "an", "the", "is", "are", "am", "be", "do", "does", "that", "also", "please"]);

/** English spellings of one meaning. Everything else must match word for word. */
const SAME_WORD = new Map<string, string>([
  ...["not", "never", "cannot"].map((word) => [word, "not"] as const),
  ...["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"]
    .map((word, value) => [word, String(value)] as const),
]);

/** Extra words in the older text that limit or reverse it, so that a newer text without them says something else. */
const LIMITS = new Set([
  "not", "no", "none", "nobody", "nothing", "without", "except", "unless", "only", "until", "if", "but", "avoid", "stop",
  "off", "false", "before", "after", "less", "fewer", "more", "over", "under", "above", "below", "minimum", "maximum",
  "min", "max", "always", "sometimes", "usually", "former", "formerly", "was", "were", "had", "no-longer", "disabled",
  "forbidden", "denied", "rejected", "cancelled", "canceled", "blocked", "closed", "instead",
]);

/** A sign, a currency or a flag: -5 is not 5. */
const SYMBOL = /^[^\p{L}\p{N}]+$/u;

/** Only in English text is a word missing from LIMITS known to be harmless. */
const ENGLISH = /\b(?:the|and|with|for|are|this)\b/i;

/** Numbers with their sign, words with inner punctuation (8.5, 10:30, v1.2.3, PR-412), and symbols that carry meaning. */
const TOKEN = /(?<![\p{L}\p{N}])[-−](?=[\p{N}.])|[\p{L}\p{N}\p{M}]+(?:[.,:/_'-][\p{L}\p{N}\p{M}]+)*|[\p{Sc}\p{Sm}\p{So}%&!#@*](?=\S)|[\p{Sc}\p{So}%]/gu;

function tokensOf(text: string): string[] {
  const tokens: string[] = [];
  const normalized = text.normalize("NFKC").replace(/[’`]/g, "'").replace(/n't\b/gi, " not").replace(/\bcan not\b/gi, "cannot");
  for (const [raw] of normalized.matchAll(TOKEN)) {
    const lower = raw.toLowerCase();
    if (FILLER.has(lower)) continue;
    // "1,200" and "1200" are the same number.
    if (/^\p{N}/u.test(lower)) tokens.push(raw.replace(/(?<=\d),(?=\d{3}(?!\d))/g, ""));
    // The case of a code, a flag letter or a camelCase name is part of it: `-p` and `-P` are different.
    else if (/\p{N}|_|^\p{L}$|\p{Ll}\p{Lu}/u.test(raw)) tokens.push(raw === "I" ? "i" : raw);
    else tokens.push(SAME_WORD.get(lower) ?? (/^[a-z']{4,}$/.test(lower) ? lower.replace(/(?:'s|(?<!s)s)$/, "") : lower));
  }
  return tokens;
}

/** The tokens of `longer` that are left when `shorter` is taken out in order, or null when it is not in there. */
function remainder(shorter: string[], longer: string[]): string[] | null {
  const left: string[] = [];
  let index = 0;
  for (const token of longer) {
    if (index < shorter.length && shorter[index] === token) index++;
    else left.push(token);
  }
  return index === shorter.length ? left : null;
}

export type FactText = { title?: string | null; text: string };

/**
 * True when merging the newer memory into the existing one could lose something: a word, number, sign or order the
 * existing text lacks, a limit only the existing text has, or a title that names another subject.
 */
export function statesDistinctFact(newer: FactText, existing: FactText): boolean {
  const text = tokensOf(existing.text);
  const extra = remainder(tokensOf(newer.text), text);
  if (extra === null) return true;
  if (extra.length > 0 && (!ENGLISH.test(newer.text) || extra.some((token) => LIMITS.has(token) || SYMBOL.test(token)))) return true;
  const known = new Set([...tokensOf(existing.title ?? ""), ...text].map((token) => token.toLowerCase()));
  return tokensOf(newer.title ?? "").some((token) => !known.has(token.toLowerCase()));
}
