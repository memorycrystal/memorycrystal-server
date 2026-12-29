/**
 * Near-duplicate vectors do not prove that two texts state the same fact. "Keep backups for 30 days" and "Keep backups
 * for 60 days" score up to 0.999, and so do pairs that differ by one name, one weekday or one "never". Before a merge
 * archives the newer text, these rules look for such a detail. A wrong "distinct" only keeps two similar memories; a
 * wrong "same" loses a fact, so every rule leans towards keeping both.
 */
import { STOPWORDS } from "./recallEngine/queryAnalysis";

/** Words that turn a statement around. Each group is one meaning. */
const POLARITY_GROUPS: ReadonlyArray<readonly string[]> = [
  ["not", "no", "never", "none", "nobody", "nothing", "without", "cannot", "avoid", "stop"],
  ["always"],
  ["before"], ["after"],
  ["enable", "enabled", "enables"], ["disable", "disabled", "disables"],
  ["allow", "allowed", "allows"], ["deny", "denied", "forbid", "forbidden", "block", "blocked"],
  ["accept", "accepted", "approve", "approved"], ["reject", "rejected", "decline", "declined"],
  ["true", "yes"], ["false"], ["off"],
  ["more", "above", "over"], ["less", "fewer", "below", "under"],
  ["minimum", "min"], ["maximum", "max"],
  ["increase", "increased", "raise", "raised"], ["decrease", "decreased", "lower", "lowered", "reduce", "reduced"],
  ["start", "started", "open", "opened"], ["end", "ended", "close", "closed", "cancelled", "canceled"],
];
const POLARITY = new Map(POLARITY_GROUPS.flatMap((group, index) => group.map((word) => [word, index] as const)));

const CALENDAR = new Set([
  "monday", "tuesday", "wednesday", "thursday", "friday", "saturday", "sunday", "january", "february", "march", "april",
  "may", "june", "july", "august", "september", "october", "november", "december", "daily", "weekly", "monthly",
  "quarterly", "yearly", "annually",
]);
const NUMBER_WORDS = new Map([
  "zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
].map((word, value) => [word, String(value)]));

type Facts = {
  /** Numbers, versions, codes and other tokens with a digit. */
  numbers: Set<string>;
  /** Weekdays, months and frequencies. */
  calendar: Set<string>;
  polarity: Set<number>;
  /** Words written with a capital letter, as stems. */
  names: Set<string>;
  /** Every word, as a stem. */
  words: Set<string>;
};

function stem(word: string): string {
  return word.length > 3 ? word.replace(/(?:'s|s)$/u, "") : word;
}

function factsOf(text: string): Facts {
  const facts: Facts = { numbers: new Set(), calendar: new Set(), polarity: new Set(), names: new Set(), words: new Set() };
  // A token keeps inner punctuation, so 8.5, 10:30, v1.2.3 and PR-412 stay whole.
  for (const match of text.normalize("NFKC").replace(/[’`]/g, "'").matchAll(/[\p{L}\p{N}]+(?:[.,:/_'-][\p{L}\p{N}]+)*/gu)) {
    const token = match[0];
    const lower = token.toLowerCase();
    if (/\p{N}/u.test(lower)) {
      // "1,200" and "1200" are the same number.
      facts.numbers.add(lower.replace(/(?<=\d),(?=\d{3}(?!\d))/g, ""));
      continue;
    }
    for (const word of lower.split(/[.,:/_-]/)) {
      const number = NUMBER_WORDS.get(word);
      if (number !== undefined) facts.numbers.add(number);
      if (/n't$/.test(word)) facts.polarity.add(0);
      const polarity = POLARITY.get(word);
      if (polarity !== undefined) facts.polarity.add(polarity);
      const root = stem(word);
      if (CALENDAR.has(root) && root !== "may" && root !== "march") facts.calendar.add(root);
      facts.words.add(root);
    }
    if (/^\p{Lu}/u.test(token) && !STOPWORDS.has(lower) && !POLARITY.has(lower)) facts.names.add(stem(lower));
  }
  return facts;
}

function sameSet<T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean {
  return a.size === b.size && [...a].every((value) => b.has(value));
}
const hasExtra = <T>(a: ReadonlySet<T>, b: ReadonlySet<T>): boolean => [...a].some((value) => !b.has(value));

/** Titles made from one template ("Acme billing", "Beta billing") name different things. */
function templateTitlesDiffer(newer: Facts, existing: Facts): boolean {
  const content = (facts: Facts) => new Set([...facts.words].filter((word) => !STOPWORDS.has(word)));
  const a = content(newer);
  const b = content(existing);
  return hasExtra(a, b) && hasExtra(b, a) && [...a].some((word) => b.has(word)) && a.size === b.size;
}

export type FactText = { title?: string | null; text: string };

/**
 * True when the newer text holds a detail that merging it into the existing one would lose: a number, date or name the
 * existing text lacks, or the opposite polarity.
 */
export function statesDistinctFact(newer: FactText, existing: FactText): boolean {
  if (newer.text.trim() === existing.text.trim()) return false;
  const a = factsOf(newer.text);
  const b = factsOf(existing.text);
  if (hasExtra(a.numbers, b.numbers) || hasExtra(a.calendar, b.calendar)) return true;
  if (!sameSet(a.polarity, b.polarity)) return true;
  if (hasExtra(a.names, b.words)) return true;
  const titleA = factsOf(newer.title ?? "");
  const titleB = factsOf(existing.title ?? "");
  return hasExtra(titleA.numbers, new Set([...titleB.numbers, ...b.numbers])) || templateTitlesDiffer(titleA, titleB);
}
