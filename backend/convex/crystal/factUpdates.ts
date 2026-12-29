/**
 * Recognizes a memory that updates an older one in other words: "We switched to a new accountant: Jonas Lind" after
 * "Our accountant is Petra Vogel". A person who writes an update rarely repeats the old text, so the two share few words
 * and neither text overlap nor near-duplicate vectors pair them. Two signs together do: the newer text says that
 * something changed, and both titles (or the older text) name the same subject.
 *
 * This only orders results and gives a hint. It never archives anything.
 */
import { STOPWORDS } from "./recallEngine/queryAnalysis";

const CHANGE = /\b(?:(?:has |have |was |were |is |are |been )?(?:changed|moved|switched|replaced|renamed|updated|rescheduled|postponed|relocated|raised|lowered|increased|reduced|extended)|no longer|not anymore|any ?more|instead of|as of|from now on|now|new|taken over|took over|takes over)\b/i;

/** Words that say that something changed, or when. They are not the subject. */
const NOT_SUBJECT = new Set([
  "new", "now", "change", "changed", "moved", "move", "switched", "replaced", "renamed", "updated", "update", "rescheduled",
  "postponed", "relocated", "raised", "lowered", "increased", "reduced", "extended", "longer", "instead", "anymore",
  "current", "latest", "old", "previous", "note", "info", "details",
]);

/** The share of the shorter title's words, or of the older text's words, that the newer memory must also have. */
const SAME_SUBJECT = 0.6;

export type DatedText = { title: string; text: string };

function subjectWords(text: string): Set<string> {
  const words = text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const subject = new Set<string>();
  for (const word of words) {
    if (word.length < 2 || STOPWORDS.has(word) || NOT_SUBJECT.has(word)) continue;
    subject.add(word.length > 3 ? word.replace(/(?:ing|(?<!s)s)$/, "") : word);
  }
  return subject;
}

function share(of: Set<string>, within: Set<string>): number {
  if (of.size === 0) return 0;
  let found = 0;
  for (const word of of) if (within.has(word)) found += 1;
  return found / of.size;
}

/** True when `newer` reads as an update of `older`. The caller has checked that it is the newer one. */
export function readsAsUpdateOf(newer: DatedText, older: DatedText): boolean {
  if (!CHANGE.test(`${newer.title}\n${newer.text}`)) return false;
  const newerTitle = subjectWords(newer.title);
  const olderTitle = subjectWords(older.title);
  const titles = newerTitle.size <= olderTitle.size ? share(newerTitle, olderTitle) : share(olderTitle, newerTitle);
  if (titles >= SAME_SUBJECT) return true;
  const newerWords = subjectWords(`${newer.title} ${newer.text}`);
  const olderWords = subjectWords(older.text);
  return olderWords.size >= 3 && share(olderWords, newerWords) >= SAME_SUBJECT;
}
