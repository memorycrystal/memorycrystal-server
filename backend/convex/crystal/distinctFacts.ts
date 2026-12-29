/**
 * Near-duplicate vectors do not prove that two texts state the same fact. "Keep backups for 30 days" and "Keep backups
 * for 60 days" score up to 0.999, and so do pairs that differ by one name, one weekday or one "never", in any language.
 * Before a merge archives the newer text, these rules check that both say the same thing in the same words. A wrong "distinct" only keeps two similar memories; a wrong "same"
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

/** Numbers with their sign, words with inner punctuation (8.5, 10:30, v1.2.3, PR-412), and symbols that carry meaning. */
const TOKEN = /(?<![\p{L}\p{N}])[-−](?=[\p{N}.])|[\p{L}\p{N}\p{M}]+(?:[.,:/_'-][\p{L}\p{N}\p{M}]+)*|[\p{Sc}\p{Sm}\p{So}%&#@*](?=\S)|!(?=[\p{L}\p{N}=])|[\p{Sc}\p{So}%]/gu;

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

export type FactText = { title?: string | null; text: string };

/**
 * True unless both texts say the same words in the same order, apart from filler, case and punctuation, and the newer
 * title names nothing that the existing memory lacks. A word that only the existing text has also counts: without
 * "proposed", "rarely" or "until noon" the newer text says something else, and no list of such words is complete.
 */
export function statesDistinctFact(newer: FactText, existing: FactText): boolean {
  const text = tokensOf(existing.text);
  const newerText = tokensOf(newer.text);
  if (newerText.length !== text.length || newerText.some((token, index) => token !== text[index])) return true;
  const known = new Set([...tokensOf(existing.title ?? ""), ...text].map((token) => token.toLowerCase()));
  return tokensOf(newer.title ?? "").some((token) => !known.has(token.toLowerCase()));
}
