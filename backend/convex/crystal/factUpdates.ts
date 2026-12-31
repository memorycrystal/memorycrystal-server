/**
 * Recognizes a memory that updates an older one in other words: "We switched to a new accountant: Jonas Lind" after
 * "Our accountant is Petra Vogel". A person who writes an update rarely repeats the old text, so the two share few words
 * and neither text overlap nor near-duplicate vectors pair them. Two signs together do: the newer text says that
 * something changed, and both titles (or the older text) name the same subject.
 *
 * This only orders results and gives a hint. It never archives anything.
 */
import { STOPWORDS } from "./recallEngine/queryAnalysis";

const CHANGE = /\b(?:(?:has |have |was |were |is |are |been )?(?:changed|moved|switched|replaced|renamed|updated|upgraded|downgraded|migrated|rescheduled|postponed|relocated|raised|lowered|increased|reduced|extended|cancell?ed|discontinued|stopped|ended|dropped|rebranded)|became|becomes|replac(?:es|ing)|no more|after the (?:rebrand|move|merger|switch|migration)|no longer|not anymore|any ?more|instead of|as of|from now on|now|new|taken over|took over|takes over|hand(?:ed|s) over to|hand(?:ed|s) (?:over )?(?:[\p{L}'’-]+ ){0,3}?(?:role|duty|duties|job|post|position|responsibilit(?:y|ies)|ownership|lead|reins|baton|seat|title|chair|watch|shift) (?:over )?to|pass(?:ed|es) (?:on )?(?:[\p{L}'’-]+ ){0,3}?(?:role|duty|duties|job|post|position|responsibilit(?:y|ies)|ownership|lead|reins|baton|seat|title|chair|watch|shift) (?:on )?to|succeed(?:ed|s) (?!(?:in|at|with|on|by|for|to|after)\b)\p{L}+|jetzt|nicht mehr|stattdessen|ab sofort|nu|niet meer|voortaan|in plaats van|maintenant|désormais|dorénavant|au lieu de|ahora|ya no|en lugar de|en vez de|adesso|non (?:[\p{L}'’]+ ){0,2}più|invece)(?![\p{L}\p{N}_])/iu;

/** Words that say that something changed, or when. They are not the subject. */
const NOT_SUBJECT = new Set([
  "new", "now", "change", "changed", "moved", "move", "switched", "replaced", "renamed", "updated", "update", "rescheduled",
  "postponed", "relocated", "raised", "lowered", "increased", "reduced", "extended", "longer", "instead", "anymore",
  "current", "latest", "old", "previous", "note", "info", "details", "became", "becomes", "replaces", "replacing", "cancelled",
  "canceled", "discontinued", "stopped", "ended", "dropped", "more", "upgraded", "downgraded", "migrated", "jetzt", "stattdessen",
  "sofort", "nu", "voortaan", "maintenant", "désormais", "dorénavant", "ahora", "adesso", "invece",
]);

const NEGATED_CHANGE = /\b(?:not|never|\p{L}+n['’]t)\s+(?:yet\s+)?(?:been\s+|being\s+)?(?:changed|moved|switched|replaced|renamed|updated|upgraded|downgraded|migrated|rescheduled|postponed|relocated|raised|lowered|increased|reduced|extended)\b/iu;

/** A proposal, a rejected idea or an open question changes nothing yet: the older memory still holds. */
const PROPOSAL = /\b(?:propos(?:al|als|ed|es|ing)|suggest(?:ion|ed|s|ing)|idea|draft|considering|undecided|rejected|declined|turned down|voted (?:down|against)|(?:not|nothing|never)(?: \w+){0,2} (?:decided|approved|agreed|confirmed|final)|(?:thinking|thought) (?:of|about)|(?:look|looked|looking) (?:at|into|for)|plan(?:s|ning)? to)\b/i;

/** These words leave open only the change that they stand next to. */
const MAYBE = /\b(?:maybe|perhaps|possibly|might|could|would|should|if)\b/i;
const MAY = /\b(?:may|MAY)\b|(?:^|[:;])\W*May\s+\p{Ll}+\b(?!\s*:)/u;
const MAYBE_CHANGE = /\b(?:chang(?:e|ing)|mov(?:e|ing)|switch(?:ing)?|replac(?:e|ing)|renam(?:e|ing))\b/i;

/** The share of the shorter title's words, or of the older text's words, that the newer memory must also have. */
const SAME_SUBJECT = 0.6;

/** The share of the older title's words that the sentence with the change must have. */
const SUBJECT_IN_CHANGE = 0.5;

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

/** An update is short. A guide that says "now" somewhere is not one, unless its title says so. */
const MAX_UPDATE_CHARS = 500;

/** The parts of the memory that say that something changed: its title, or single sentences. */
function changeSentences({ title, text }: DatedText): string[] {
  const sentences = text.length > MAX_UPDATE_CHARS ? [] : text.split(/(?<=[.!?;])\s+|\n+/);
  return [title, ...sentences].filter((part) => CHANGE.test(part) && !/\?\s*$/.test(part) && !NEGATED_CHANGE.test(part));
}

function changeStatements(memory: DatedText): Set<string> {
  return subjectWords(changeSentences(memory).join("\n"));
}

/** True when the memory only considers, proposes or rejects a change. */
function isOnlyProposal({ title, text }: DatedText): boolean {
  if (text.length > MAX_UPDATE_CHARS) return false;
  return PROPOSAL.test(`${title}\n${text}`) ||
    [title, ...text.split(/(?<=[.!?;])\s+|\n+/)].some((part) => (MAYBE.test(part) || MAY.test(part)) && (CHANGE.test(part) || MAYBE_CHANGE.test(part)));
}

/** "Room A" and "Room B", "Kiosk 1" and "Kiosk 2", "Q3" and "Q4": a letter or small number that tells two things apart. */
const LABEL = /(?<=[\p{L}\p{N}.)]\s#?)(?:\p{Lu}|\d{1,2}\p{L}?)(?![\p{L}\p{N}'’%:.,]\S|[\p{L}\p{N}'’%])|(?<=\b(?:room|floor|unit|building|door|gate|phase|team|group|site|wing|zone|block|dock|bay|line)\s)[b-z](?![\p{L}\p{N}'’])|\bQ[1-4]\b/gu;

/** After these words a number is the value: "Team size 12". So is a number before a unit: "Rent 40 euros". */
const VALUE_BEFORE_LABEL = /\b(?:size|count|rate|price|cost|costs|fee|rent|limit|budget|age|total|score|max|min|minimum|maximum|version|to|at|is|are|of|for|from|by|until|on|in|now|than|and|or|january|february|march|april|may|june|july|august|september|october|november|december)\s*$/i;

function labelsOf(title: string): Set<string> {
  // "Standup moved to room B": the label is the new value.
  const subject = title.split(/\b(?:now|moved|moves|switched|changed|relocated|renamed)\b/i)[0];
  return new Set([...subject.matchAll(LABEL)]
    .filter((match) => !(/^\d/.test(match[0]) && VALUE_BEFORE_LABEL.test(subject.slice(0, match.index))))
    .map(([label]) => label.toLowerCase()));
}

/** A record code that starts with letters, "PO-7714", "HO-88-1201", "web-03", or a plain number, "5521", "2026-118", "2026/118"; not a date. */
const RECORD = /(?<![\p{L}\p{N}-])(?:(?!V-?\d)[A-Z]{1,5}-?\d{2,}(?:-\d+)*|\p{Ll}{2,8}-(?!(?:19|20)\d\d(?!\d))\d{2,}|(?!\d{1,2}[-/](?:19|20)\d\d(?!\d))(?:\d{2,}[-/]\d{3,}|\d{3,}))(?![\p{L}\p{N}]|[.,:/-]\d)/gu;
const recordKey = (record: string) => record.replace(/-/g, "").toUpperCase();
const isYear = (record: string) => /^(?:19|20)\d\d$/.test(record);
/** ISO 4217 currency codes. */
export const CURRENCY = `(?:AED|AFN|ALL|AMD|ANG|AOA|ARS|AUD|AWG|AZN|BAM|BBD|BDT|BGN|BHD|BIF|BMD|BND|BOB|BRL|BSD|BTN|BWP|BYN|BZD|CAD|CDF|CHF|CLP|CNY|COP|CRC|CUP|CVE|CZK|DJF|DKK|DOP|DZD|EGP|ERN|ETB|EUR|FJD|FKP|GBP|GEL|GHS|GIP|GMD|GNF|GTQ|GYD|HKD|HNL|HTG|HUF|IDR|ILS|INR|IQD|IRR|ISK|JMD|JOD|JPY|KES|KGS|KHR|KMF|KPW|KRW|KWD|KYD|KZT|LAK|LBP|LKR|LRD|LSL|LYD|MAD|MDL|MGA|MKD|MMK|MNT|MOP|MRU|MUR|MVR|MWK|MXN|MYR|MZN|NAD|NGN|NIO|NOK|NPR|NZD|OMR|PAB|PEN|PGK|PHP|PKR|PLN|PYG|QAR|RON|RSD|RUB|RWF|SAR|SBD|SCR|SDG|SEK|SGD|SHP|SLE|SOS|SRD|SSP|STN|SVC|SYP|SZL|THB|TJS|TMT|TND|TOP|TRY|TTD|TWD|TZS|UAH|UGX|USD|UYU|UZS|VES|VND|VUV|WST|XAF|XCD|XCG|XOF|XPF|YER|ZAR|ZMW|ZWG|ZWL)`;
const CURRENCY_WORD = new RegExp(String.raw`^${CURRENCY}$`, "i");
const CURRENCY_AMOUNT = new RegExp(String.raw`^${CURRENCY}(?:\d|-\d+(?:-\d+)?$)`, "i");
/** A unit right after a number makes it an amount: "4200 dollars", "500 requests", "4200 a month", "4200 pro Monat". */
const UNIT_AFTER = new RegExp(String.raw`^\s*(?:\p{Sc}|%|${CURRENCY}(?![\p{L}\p{N}])|(?:(?:a|an|per|par|pro|al|im|au)\s+)?(?:percent|prozent|por ?ciento|pour ?cent|dollars?|euros?|pounds?|francs?|kronor|kroner|kr|requests?|runs?|seats?|items?|units?|pieces?|people|persons?|personen|personnes|personas|days?|weeks?|months?|years?|hours?|minutes?|seconds?|tage?n?|wochen?|monate?n?|jahre?n?|stunden?|jours?|semaines?|mois|ans?|heures?|d[ií]as?|semanas?|mes(?:es)?|años?|horas?|calendar|metres?|meters?|kg|km|cm|mm|gb|mb|tb|kb|kwh|kw|sq|square)(?![\p{L}\p{N}]))`, "iu");
/** A word right before a number that makes it a value: "rent 4200", "port 8080", "still 4200". */
const RECORD_VALUE_WORD = /^(?:port|ports|version|ver|v|year|years|quota|allowance|cap|capacity|salary|balance|deposit|amount|no|number|still|again|exactly|until|since|before|after|around|about|over|under|than|per|plus|minus|times|x)$/i;
const wordBefore = (text: string) => /(\p{L}+)\s+$/u.exec(text)?.[1].toLowerCase();
const valueWord = (word: string) => VALUE_BEFORE_LABEL.test(word) || RECORD_VALUE_WORD.test(word) || CURRENCY_WORD.test(word);
const recordsIn = ({ title, text }: DatedText) => new Set([...`${title}\n${text}`.matchAll(RECORD)].map((match) => recordKey(match[0])));

/** True when both titles carry a label, and not the same one. */
function nameSiblings(a: DatedText, b: DatedText): boolean {
  const left = labelsOf(a.title);
  const right = labelsOf(b.title);
  return left.size > 0 && right.size > 0 && ([...left].some((label) => !right.has(label)) || [...right].some((label) => !left.has(label)));
}

const wordAfter = (text: string) => /^\s+(\p{L}+)/u.exec(text)?.[1].toLowerCase();

/** The bare numbers of a title, each with the word right before it: "Customer 5521 discount" has customer 5521. */
function titleNumbers(title: string): { word: string; number: string }[] {
  return [...title.matchAll(RECORD)].flatMap((match) => {
    const word = wordBefore(title.slice(0, match.index));
    const plain = !/\p{L}/u.test(match[0]) && !isYear(match[0]) && word !== undefined && !valueWord(word) &&
      !UNIT_AFTER.test(title.slice(match.index + match[0].length));
    return plain ? [{ word, number: match[0] }] : [];
  });
}

/**
 * True when the question names a record that the older memory holds and the newer one does not. A code that starts with letters
 * is a record unless it is a currency and an amount ("USD4200", "EUR40-60"). A bare number is one only when both titles carry a number
 * after the same word, the numbers differ, and the question has that word with the older title's number and goes on
 * differently, with no unit after it: "What discount does customer 5521 get?" for "Customer 5521 discount" and
 * "Customer 5530 discount".
 */
export function askedRecordOnlyIn(query: string, older: DatedText, newer: DatedText): boolean {
  const newerTitle = titleNumbers(newer.title);
  const olderTitle = titleNumbers(older.title).filter(({ word, number }) =>
    newerTitle.some((other) => other.word === word && other.number !== number));
  const asked = [...query.matchAll(RECORD)].filter((match) => {
    if (/\p{L}/u.test(match[0])) return !CURRENCY_AMOUNT.test(match[0]);
    const word = wordBefore(query.slice(0, match.index));
    const rest = query.slice(match.index + match[0].length);
    const after = wordAfter(rest);
    return !UNIT_AFTER.test(rest) && olderTitle.some((place) => place.word === word && place.number === match[0] &&
      (after === undefined || wordAfter(older.title.slice(older.title.indexOf(match[0]) + match[0].length)) !== after));
  }).map((match) => recordKey(match[0]));
  if (asked.length === 0) return false;
  const [inOlder, inNewer] = [recordsIn(older), recordsIn(newer)];
  return asked.some((record) => inOlder.has(record) && !inNewer.has(record));
}

/** Words that take a value away, or put another one in its place. */
const LEAVES_VALUE = /\b(?:from|no|not|cannot|never|longer|without|left|leaves|quit|until|was|were|used to|previous(?:ly)?|former(?:ly)?|old|chang(?:ed|es)|replac\w*|switch\w*|moved|instead|rather than|cancell?ed|stopped|ended|dropped|discontinued|hand(?:ed|s) over to|hand(?:ed|s) (?:over )?(?:[\p{L}'’-]+ ){0,3}?(?:role|duty|duties|job|post|position|responsibilit(?:y|ies)|ownership|lead|reins|baton|seat|title|chair|watch|shift) (?:over )?to|pass(?:ed|es) (?:on )?(?:[\p{L}'’-]+ ){0,3}?(?:role|duty|duties|job|post|position|responsibilit(?:y|ies)|ownership|lead|reins|baton|seat|title|chair|watch|shift) (?:on )?to|succeed(?:ed|s) (?!(?:in|at|with|on|by|for|to|after)\b)\p{L}+)\b|n['’]t\b|->|→|(?<!\p{L})(?:nicht mehr|niet meer|ya no|non (?:[\p{L}'’]+ ){0,2}più|stattdessen|in plaats van|au lieu de|en lugar de|en vez de|invece)(?!\p{L})/iu;

const digitsOf = (words: Iterable<string>) => [...words].filter((word) => /\d/.test(word));

/**
 * True when the newer text still names the older value and takes nothing away: "Selstad raised prices; we keep buying nets
 * there" after "Nets come from Selstad". The value is a name or a number if the older text has one, else all its words.
 */
function keepsOldValue(newer: DatedText, older: DatedText): boolean {
  if (LEAVES_VALUE.test(`${newer.title}\n${newer.text}`)) return false;
  const titles = subjectWords(`${newer.title} ${older.title}`);
  const all = [...subjectWords(older.text)].filter((word) => !titles.has(word));
  const names = subjectWords([...older.text.matchAll(/(?<=[\p{L}\p{N},]\s)\p{Lu}[\p{L}\p{N}]+|[\p{L}\p{N}]*\d[\p{L}\p{N}]*/gu)].join(" "));
  const value = all.some((word) => names.has(word)) ? all.filter((word) => names.has(word)) : all;
  const said = subjectWords(newer.text);
  if (value.length === 0 || value.some((word) => !said.has(word))) return false;
  return digitsOf(value).length === 0 || digitsOf(said).every((word) => value.includes(word));
}

function share(of: Set<string>, within: Set<string>): number {
  if (of.size === 0) return 0;
  let found = 0;
  for (const word of of) if (within.has(word)) found += 1;
  return found / of.size;
}

/** What an update says is over: "no longer X", "replacing X", "instead of X", "not X any more", "since X left". */
const OLD_VALUE = [
  /\b(?:no longer|replac(?:es|ed|ing)|instead of|rather than)\s+([^.,;:!?()\n]+)/gi,
  /\bnot\s+([^.,;:!?()\n]+?)\s+any ?more\b/gi,
  /\bsince\s+([^.,;:!?()\n]+?)\s+(?:left|quit|retired|resigned)\b/gi,
];

/** An old value is a name or a few words. What follows it is the rest of the sentence. */
const OLD_VALUE_WORDS = 3;

/**
 * True when the newer text names the older memory's value as over, and the rest of the older memory is about the same
 * thing: "Pieter Hoek became CEO of Morvant, replacing Lucia Brandt" after "The CEO of Morvant is Lucia Brandt". The
 * titles do not have to match, because the old value already ties the two together.
 */
function namesOldValueOf(newer: DatedText, older: DatedText): boolean {
  if (newer.text.length > MAX_UPDATE_CHARS || older.text.length > MAX_UPDATE_CHARS) return false;
  const newerText = `${newer.title}\n${newer.text}`;
  const olderWords = subjectWords(older.text);
  return OLD_VALUE.some((cue) => [...newerText.matchAll(cue)].some(([, clause]) => {
    const value = [...subjectWords(clause)].slice(0, OLD_VALUE_WORDS);
    if (value.length === 0 || share(new Set(value), olderWords) < 0.5) return false;
    const rest = new Set([...olderWords].filter((word) => !value.includes(word)));
    const newerWords = subjectWords(newerText);
    return [...rest].filter((word) => newerWords.has(word)).length >= 2 && share(rest, newerWords) >= SAME_SUBJECT;
  }));
}

/** True when `newer` reads as an update of `older`. The caller has checked that it is the newer one. */
export function readsAsUpdateOf(newer: DatedText, older: DatedText): boolean {
  if (sameWordsReordered(newer.text, older.text) || isOnlyProposal(newer) || nameSiblings(newer, older)) return false;
  if (namesOldValueOf(newer, older)) return true;
  const changed = changeStatements(newer);
  if (changed.size === 0 || keepsOldValue(newer, older)) return false;
  const newerTitle = subjectWords(newer.title);
  const olderTitle = subjectWords(older.title);
  // The change must be about the older memory's subject, not a "now" or "new" elsewhere in a longer note.
  if (olderTitle.size > 0 && share(olderTitle, changed) < SUBJECT_IN_CHANGE) return false;
  const titles = newerTitle.size <= olderTitle.size ? share(newerTitle, olderTitle) : share(olderTitle, newerTitle);
  if (titles >= SAME_SUBJECT) return true;
  const newerWords = subjectWords(`${newer.title} ${newer.text}`);
  const olderWords = subjectWords(older.text);
  return olderWords.size >= 3 && share(olderWords, newerWords) >= SAME_SUBJECT;
}

/** Words that are often the value that changed, not the subject. */
const VALUE_WORD = /\d|^(?:mon|tues|wednes|thurs|fri|satur|sun)day$|^(?:january|february|march|april|may|june|july|august|september|october|november|december)$/;

/** True when each title names something that the other memory never mentions: cats and dogs, garage and cellar. */
function nameDifferentSubjects(a: DatedText, b: DatedText): boolean {
  const namesItsOwn = (one: DatedText, other: DatedText) => {
    const known = subjectWords(`${other.title} ${other.text}`);
    return [...subjectWords(one.title)].some((word) => !VALUE_WORD.test(word) && !known.has(word));
  };
  return namesItsOwn(a, b) && namesItsOwn(b, a);
}

/** Where a sentence gives its value: "The rent is 4200", "Rent: 4200". */
const VALUE_VERB = /^(?:is|are|was|were|costs?|equals)$/;

/** "From February the rent is ...", "As of May 2026, the rent is ...": when the value starts. */
const STARTS_WITH_DATE = /^\s*(?:from|since|as of|starting|beginning|effective|now|currently|today)\b/i;
const DATE_WORDS = 5;

/**
 * True when both texts are one sentence with another number: "The rent for the depot is 4200 euros" and "... is 5100 euros".
 * A number in front of the verb is part of the subject ("Berth 4 is ..."), and so is a date in the title.
 */
function restatesWithOtherNumber(newer: DatedText, older: DatedText): boolean {
  if (nameSiblings(newer, older) || nameDifferentSubjects(newer, older) || isOnlyProposal(newer)) return false;
  const titles = [newer, older].map(({ title }) => [...subjectWords(title)].filter((word) => VALUE_WORD.test(word)));
  if (titles[0].length > 0 && titles[1].length > 0 && titles[0].join(" ") !== titles[1].join(" ")) return false;
  const parts = (text: string) => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+(?:[.,:]\p{N}+)*|[:=]/gu) ?? [];
  const said = parts(newer.text);
  const right = parts(older.text);
  const extra = said.length - right.length;
  const left = extra > 0 && extra <= DATE_WORDS && STARTS_WITH_DATE.test(newer.text) ? said.slice(extra) : said;
  const verb = right.findIndex((part) => VALUE_VERB.test(part) || part === ":" || part === "=");
  if (verb < 1 || left.length !== right.length || subjectWords(right.slice(0, verb).join(" ")).size === 0) return false;
  const changed = right.flatMap((part, index) => part === left[index] ? [] : [index]);
  return changed.length > 0 && changed.every((index) => index > verb && /\d/.test(left[index]) && /\d/.test(right[index]));
}

/** True when `newer` can stand in for `older` in an answer: an update of it that is about the same subject. */
export function replacesInRecall(newer: DatedText, older: DatedText): boolean {
  return restatesWithOtherNumber(newer, older) || readsAsUpdateOf(newer, older) && (namesOldValueOf(newer, older) || !nameDifferentSubjects(newer, older));
}

const wordsOf = (text: string): string[] => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** "From Ana to Ben" and "from Ben to Ana" are two facts, not two versions of one. */
function sameWordsReordered(a: string, b: string): boolean {
  const left = wordsOf(a);
  const right = wordsOf(b);
  return left.length === right.length && left.join(" ") !== right.join(" ") &&
    [...left].sort().join(" ") === [...right].sort().join(" ");
}

const NEGATION = new Set(["not", "never", "no", "t", "cannot"]);

/** True when one text only adds words to the other: "does not want calls" and "does not usually want calls" can both hold. */
function onlyAddsWords(newer: string, older: string): boolean {
  if (CHANGE.test(newer)) return false;
  const [short, long] = [wordsOf(newer), wordsOf(older)].sort((left, right) => left.length - right.length);
  let position = 0;
  const added = long.filter((word) => {
    if (word !== short[position]) return true;
    position += 1;
    return false;
  });
  return position === short.length && added.length > 0 && !added.some((word) => NEGATION.has(word));
}

/** A verb that divides a sentence into its subject and what it says: "The router in Oslo is ...", "Priya wears ...". */
const DIVIDES = /^(?:is|are|was|were|has|have|had|will|costs?|equals|:|=|\p{L}{2,}[^s\P{L}]s)$/u;
/** The slot after one of these holds what the sentence says, not what it is about: "We use Ana's scanner". */
const ALREADY_SAID = /^(?:is|are|was|were|has|have|had|will|costs?|equals|:|=|i|we|they|you|he|she|it)$/;
/** "The router in Oslo", "the contract with Fennel": the word that ties a name to the subject. */
const TIES_TO_SUBJECT = /^(?:in|at|on|for|of|with)$/;
const ARTICLE = /^(?:the|our|my|your|their|his|her|a|an)$/;
const PARTICLE = /^(?:van|von|der|den|de|da|di|del|della|du|des|la|le|ter|ten|bin|ibn|al|el|dos|das|do)$/;

type Slot = { at: number; left: string[]; right: string[] };

const OPPOSITE = new Map([["before", "after"], ["above", "below"], ["with", "without"], ["first", "last"]].flatMap(([a, b]) => [[a, b], [b, a]]));
const NEGATED_FORM: Readonly<Record<string, string>> = { cannot: "can", "can't": "can", "won't": "will", "shan't": "shall" };
const polarityWords = (words: string[]) => {
  let negations = 0;
  const rest = words.map((word) => word.toLowerCase().replace(/’/g, "'")).flatMap((word) => {
    if (NEGATION.has(word) && word !== "cannot") return negations++, [];
    const plain = NEGATED_FORM[word] ?? (word.endsWith("n't") ? word.slice(0, -3) : undefined);
    if (plain !== undefined) negations++;
    const base = plain ?? word;
    return /^(?:do|does|did)$/.test(base) ? [] : [base];
  });
  return { negations, rest: rest.join(" ") };
};
const flips = ({ left, right }: Slot) => {
  if (left.length === 1 && right.length === 1 && OPPOSITE.get(left[0].toLowerCase()) === right[0].toLowerCase()) return true;
  const [a, b] = [polarityWords(left), polarityWords(right)];
  return a.rest === b.rest && a.negations % 2 !== b.negations % 2;
};
const GIVEN = /^(?:gave|sent|lent|sold|paid|mailed|emailed|shipped|delivered|issued|awarded|showed|told|wrote|brought|offered)$/;

/** Where two sentences differ, in order. `at` counts the shared words before the slot. */
function differences(a: string[], b: string[]): { shared: string[]; slots: Slot[] } {
  const same = (i: number, j: number) => a[i].toLowerCase() === b[j].toLowerCase();
  const length = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      length[i][j] = same(i, j) ? length[i + 1][j + 1] + 1 : Math.max(length[i + 1][j], length[i][j + 1]);
    }
  }
  const shared: string[] = [];
  const slots: Slot[] = [];
  let slot: Slot | undefined;
  for (let i = 0, j = 0; i < a.length || j < b.length;) {
    if (i < a.length && j < b.length && same(i, j)) {
      shared.push(a[i].toLowerCase());
      slot = undefined;
      i += 1;
      j += 1;
      continue;
    }
    if (!slot) slots.push(slot = { at: shared.length, left: [], right: [] });
    if (j >= b.length || i < a.length && length[i + 1][j] >= length[i][j + 1]) slot.left.push(a[i++]);
    else slot.right.push(b[j++]);
  }
  return { shared, slots };
}

/**
 * True when both texts say the same kind of thing about two subjects: "The router in Oslo is at 10.0.4.1" and "The router
 * in Bergen is at 10.0.7.1". Under one title, "Router address", only the sentence tells them apart. "The lead developer is
 * Ana" and "... is Ben" have one subject, and so have "Petra is our accountant" and "Jonas is our accountant".
 */
function describeDifferentSubjects(newer: DatedText, older: DatedText): boolean {
  if (CHANGE.test(newer.text) || newer.text.length > MAX_UPDATE_CHARS || older.text.length > MAX_UPDATE_CHARS) return false;
  const [a, b] = [newer, older].map(({ text }) =>
    text.normalize("NFKC").trim().split(/(?<=[.!?;])\s+|\n+/)[0].match(/(?<![\p{L}\p{N}])\p{L}(?:\+\+|#)(?![\p{L}\p{N}])|[\p{L}\p{N}]+(?:['’.,:@/_-]+[\p{L}\p{N}]+)*|[:=]/gu) ?? []);
  const { shared, slots } = differences(a, b);
  const capitals = new Set([...a.slice(1), ...b.slice(1)].filter((word) => /^\p{Lu}/u.test(word)).map((word) => word.toLowerCase()));
  const names = (words: string[], pattern: RegExp) =>
    words.some((word) => pattern.test(word) && !VALUE_WORD.test(word.toLowerCase()) && !STOPWORDS.has(word.toLowerCase()));
  if (slots.some(flips) && slots.some((slot) => !flips(slot) && names(slot.left, /\p{L}/u) && names(slot.right, /\p{L}/u))) return true;
  return slots.some((slot, index) => {
    if (!names(slot.left, /\p{L}/u) || !names(slot.right, /\p{L}/u)) return false;
    const before = shared.slice(0, slot.at);
    const tie = ARTICLE.test(before[before.length - 1] ?? "") ? before[before.length - 2] : before[before.length - 1];
    let lead = before.length;
    const particlesAfterName = (end: number) => {
      let start = end;
      while (start > 0 && PARTICLE.test(before[start - 1])) start--;
      return start < end && capitals.has(before[start - 1] ?? "");
    };
    while (lead > 0 && !ARTICLE.test(before[lead - 1]) && (capitals.has(before[lead - 1]) || particlesAfterName(lead))) lead--;
    const nameTie = ARTICLE.test(before[lead - 1] ?? "") ? before[lead - 2] : before[lead - 1];
    const given = before.findIndex((word) => GIVEN.test(word));
    const handedTo = nameTie === "to" && given >= 0 && !/^(?:is|are|was|were|be|been|being|gets?|got)$/.test(before[given - 1] ?? "");
    if ((/^(?:for|of)$/.test(nameTie ?? "") || handedTo) && names(slot.left, /^\p{Lu}/u) && names(slot.right, /^\p{Lu}/u)) return true;
    // A date is not a second value: "Ana leads the team since May".
    const rest = shared.slice(slot.at, slots[index + 1]?.at ?? shared.length);
    const modifiesHead = rest.length > 1 && !capitals.has(rest[0]) &&
      (!DIVIDES.test(rest[0]) || rest.slice(1).some((word) => /^(?:is|are|was|were|has|have|had|will)$/.test(word)));
    const values = slots.filter((other, position) => position !== index && other.left.length > 0 && other.right.length > 0 &&
      (modifiesHead || !/^(?:since|from|until|starting)$/.test(shared[other.at - 1] ?? "")));
    if (before.some((word) => ALREADY_SAID.test(word))) {
      return /^(?:for|of)$/.test(tie ?? "") && values.length > 0 && names(slot.left, /^\p{Lu}/u) && names(slot.right, /^\p{Lu}/u);
    }
    if (!rest.some((word) => DIVIDES.test(word)) || /^(?:from|to|by)$/.test(tie ?? "")) return false;
    if (TIES_TO_SUBJECT.test(tie ?? "")) return true;
    return values.length > 0 && !(/^(?:is|are|was|were)$/.test(rest[0]) && ARTICLE.test(rest[1] ?? ""));
  });
}

/**
 * True when both titles name the same subject, apart from words such as "new" and "updated", and the newer text gives it
 * another value. Texts with the same words in another order, or about two subjects, state different facts.
 */
export function newVersionByTitle(newer: DatedText, older: DatedText): boolean {
  const subject = [...subjectWords(newer.title)].join(" ");
  return subject !== "" && subject === [...subjectWords(older.title)].join(" ") &&
    !isOnlyProposal(newer) && !nameSiblings(newer, older) && !keepsOldValue(newer, older) &&
    !describeDifferentSubjects(newer, older) &&
    !sameWordsReordered(newer.text, older.text) && !onlyAddsWords(newer.text, older.text);
}
