// ILL-245: Recall coverage diagnostics and promotion helpers
// Extracted from mcp.ts to make testable

import type { LocalRecallTuning } from "./localEmbeddings";
import { identifierShape, identifiersIn } from "./recallIdentifiers";
import { CURRENCY } from "./factUpdates";
import { RECALL_V2_CALIBRATION, clockDay, computeRelevance, PROMOTION_MESSAGE_SCORE, TIME_ZONE } from "./recallRanking";
import { analyzeQuery, STOPWORDS } from "./recallEngine/queryAnalysis";
import type { RecallIntent } from "./recallRanking";

export interface MemoryHit {
  memoryId: string;
  score: number;
  relevance?: number;
  [key: string]: any;
}

export interface MessageHit {
  messageId: string;
  score: number;
  relevance?: number;
  subjects?: string[];
  content: string;
  channel?: string;
  sessionKey?: string;
  [key: string]: any;
}

export interface CoverageDiagnostics {
  quality: "strong" | "weak" | "none";
  memoryRelevanceMax: number;
  messageRelevanceMax: number;
  padded: boolean;
  note: string;
  relevanceFloor: number;
  vectorFloor: number;
  strongThreshold: number;
  injectScoreThreshold: number;
  missingTerms?: string[];
}

export interface PromotionCandidate {
  messageId: string;
  score: number;
  reason: "no_memory_for_attribute" | "weak_memory_stronger_message";
  suggestedCategory: "person" | "fact";
  attribute: string;
}

/** First-name tokens from at most the caller's bounded person-memory titles. */
export function firstNameTokensFromPersonTitles(
  titles: readonly string[],
  accountHolderName = "",
): string[] {
  const holderTokens = new Set(accountHolderName.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const titlePrefixes = new Set(["dr", "mr", "mrs", "ms", "mx", "prof", "person", "profile", "client", "contact"]);
  const personMarkers = new Set([
    ...titlePrefixes, "wife", "husband", "spouse", "partner", "coach", "friend", "daughter", "son",
    "mother", "father", "brother", "sister", "therapist", "doctor", "colleague", "of",
  ]);
  const nonNameTokens = new Set([
    ...STOPWORDS, "user", "preferred", "name", "birthday", "birth", "date", "personal", "fact", "facts",
    "memory", "memories", "profile", "notes", "note", "details", "information", "info", "contact",
  ]);
  const names = new Set<string>();
  for (const title of titles.slice(0, 200)) {
    const tokens = (title.toLowerCase().match(/[a-z]+(?:'[a-z]+)?/g) ?? [])
      .map((token) => token.replace(/'s$/, ""));
    const plausibleName = (token: string | undefined) => Boolean(token && token.length > 1 &&
      /^[a-z]+$/.test(token) && !nonNameTokens.has(token) && !personMarkers.has(token));
    const addName = (token: string | undefined) => {
      if (plausibleName(token) && !holderTokens.has(token!)) names.add(token!);
    };

    // Plain person titles start with a first name; explicit relationship/title
    // markers permit the first name in the immediately following position.
    if (personMarkers.has(tokens[0] ?? "")) addName(tokens[1]);
    else addName(tokens[0]);
    for (let index = 0; index < tokens.length - 1; index += 1) {
      if (personMarkers.has(tokens[index])) addName(tokens[index + 1]);
    }
  }
  return [...names];
}

function topLacksAskedCode(query: string, top: MemoryHit | undefined, memories: MemoryHit[]): boolean {
  const named = (memory: MemoryHit) => identifiersIn(`${memory.title ?? ""} ${memory.content ?? ""}`);
  const shapes = new Set(memories.flatMap(named).map(identifierShape));
  const inTop = new Set(top ? named(top) : []);
  return identifiersIn(query).some((code) => shapes.has(identifierShape(code)) && !inTop.has(code));
}

const ASKED_ROLE = /\bwho(?:'s|’s|\s+is|\s+are|\s+was|\s+were)\s+(?:the|our|my|their|your)\s+((?:[\p{Ll}-]+\s+){0,2}?[\p{Ll}-]+?)(?=\s+(?:of|for|at|in|on|to|with|behind|that|who)\b|\s*[?.!]|\s*$)/u;
const GENERIC_ROLES = new Set(["person", "people", "one", "ones", "someone", "guy", "man", "woman", "individual"]);
const SAME_ROLE = [
  ["landlord", "landlady", "owner", "owns", "owned", "lessor", "lets", "letting"],
  ["lawyer", "attorney", "solicitor", "counsel"],
  ["accountant", "bookkeeper"],
  ["doctor", "physician", "gp"],
];
const stemOf = (word: string) => (word.length > 3 ? word.replace(/(?:es|s)$/, "") : word);

function askedRoleMissing(query: string, memories: MemoryHit[]): boolean {
  const role = ASKED_ROLE.exec(query.normalize("NFKC").toLowerCase())?.[1].split(/\s+/).at(-1);
  if (!role || GENERIC_ROLES.has(role)) return false;
  const stem = stemOf(role);
  const prefix = stem.length >= 5 ? stem.slice(0, Math.max(5, stem.length - 2)) : undefined;
  const synonyms = new Set(SAME_ROLE.find((group) => group.includes(stem) || group.includes(role)) ?? []);
  return !memories.some((memory) =>
    (`${memory.title ?? ""} ${memory.content ?? ""}`.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}-]+/gu) ?? []).some((word) =>
      synonyms.has(word) || stemOf(word) === stem || (prefix !== undefined && word.startsWith(prefix))));
}

/**
 * Build coverage diagnostics for recall response.
 * Reports quality (strong/weak/none), max relevance scores, and promotion note.
 */
const CALENDAR = /^(?:january|february|march|april|may|june|july|august|september|october|november|december|monday|tuesday|wednesday|thursday|friday|saturday|sunday)$/;
const UNMARKED: Readonly<Record<string, string>> = { ø: "o", ł: "l", đ: "d", ħ: "h", ı: "i", ß: "ss", æ: "ae", œ: "oe", þ: "th" };
const foldName = (word: string) =>
  word.toLowerCase().normalize("NFKD").replace(/\p{M}+/gu, "").replace(/[øłđħıßæœþ]/g, (letter) => UNMARKED[letter]).replace(/['’]s$/, "");
const wordsIn = (text: string) => text.normalize("NFKC").match(/[\p{L}\p{N}]+(?:['’]\p{L}+)?/gu) ?? [];

const HONORIFICS = new Set(["dr", "mr", "mrs", "ms", "prof"]);
const ASKED_TIME = /\b(?:what\s+(?:exact\s+)?time|at\s+what\s+time)\b(?!\s+(?:zones?|frames?|periods?|of)\b)/i;
const HOUR = String.raw`(?:[01]?\d|2[0-3])`;
const CLOCK_RANGE = String.raw`\s?(?:-|–|to|until|till|through|bis|à)\s?${HOUR}`;
const AMOUNT = String.raw`\d+(?:[.,]\d+)*`;
const DATE_OR_PRICE = new RegExp(String.raw`(?<![\p{L}\p{N}.,])\d{1,4}([-/.])\d{1,2}\1\d{1,4}(?!\p{N})|(?:\p{Sc}|(?<![\p{L}\p{N}])${CURRENCY})\s?${AMOUNT}(?:\s?[-–]\s?\p{Sc}?${AMOUNT})?|(?<![\p{L}\p{N}.,])${AMOUNT}(?:\s?[-–]\s?${AMOUNT})?\s?(?:\p{Sc}|${CURRENCY}(?!\p{L}))`, "gu");
const TIME_GIVEN = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${HOUR}[:.][0-5]\d(?!\d)|${HOUR}\s?(?:[aApP]\.?[mM](?![\p{L}\p{N}])|[uU]hr(?!\p{L})|[hH](?:[0-5]\d)?(?![\p{L}\p{N}])|\s+[lL]ocal\s+[tT]ime(?![\p{L}\p{N}]))|0\d[0-5]\d(?!\d))`, "u");
const CLOCK_NUMBER = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:(?:[aA]t|[uU]m|à|a las|alle|om|kl\.?|klockan|klokken|[fF]rom|[uU]ntil|till|bis|von|ab|dès)\s+${HOUR}(?:${CLOCK_RANGE})?|${HOUR}${CLOCK_RANGE})(?![\p{L}\p{N}]|[-/.]\d)(\s*\(|\s+[-–—]\s|\s*(?:[.,;:!?)\]](?!\d)|$)|\s+([\p{L}\p{M}]+)(?=(?:\s+([\p{L}\p{M}]+))?))?`, "gu");
const NAMED_TIME = /(?<![\p{L}\p{N}])(?:noon|midnight|midday)(?![\p{L}\p{N}])/iu;
const CLOCK_FOLLOWERS = new Set("a ab aber about above across after against all along although am amid among an and another antes any après around as at au auf aux außer avant avec because before behalve behind below beside besides between beyond bis both but by cada chaque con daily das de del della dem den der des despite después det di die dopo du durante during dès e each een efter ein eine einem einen either el elke eller en et ett etter every except excepto few fino for from för före før für gli h hasta her het heure heures his horas hver i if il im in inside into its jede jeden jusqu l la las last le les like lo los ma maar mais many med men met mit most my na nach near neither next nightly no nor o och oclock oder of off og ogni ohne on once onto op or ore other ou our outside over para past pendant per pero plus por pour prima på salvo sans sauf senza several sharp sin since so some than that the their then these this those though through throughout tijdens till to today todos tomorrow tonight tot tous toward towards tranne uden uhr un und under undtagen une unless unntatt until up upon utan uten utom uur van varje via von voor vor weekday weekdays weekend weekends wenn when whenever where whereas while with within without während y yet your zonder".split(" "));

function clockFollower(word: string | undefined, next: string | undefined): boolean {
  if (word === undefined) return true;
  const plain = word.normalize("NFC").toLowerCase();
  if (plain === "local") return next?.toLowerCase() === "time";
  return CLOCK_FOLLOWERS.has(plain) || clockDay(word) || TIME_ZONE.test(word);
}

function timeGiven(text: string): boolean {
  const plain = text.replace(DATE_OR_PRICE, " ");
  return TIME_GIVEN.test(plain) || NAMED_TIME.test(text) || [...plain.matchAll(CLOCK_NUMBER)].some(([, follows, word, next]) => follows !== undefined && clockFollower(word, next));
}

function askedTimeMissing(query: string, memories: MemoryHit[]): boolean {
  return ASKED_TIME.test(query) && !memories.slice(0, 3).some((memory) => timeGiven(`${memory.title ?? ""} ${memory.content ?? ""}`));
}

function withinOneEdit(a: string, b: string): boolean {
  if (Math.abs(a.length - b.length) > 1 || b.length < 4) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i++;
  return a.slice(i + (a.length >= b.length ? 1 : 0)) === b.slice(i + (b.length >= a.length ? 1 : 0));
}

function askedNameMissing(query: string, memories: MemoryHit[]): boolean {
  if (query === query.toLowerCase() || query === query.toUpperCase()) return false;
  const held = new Set(memories.flatMap((memory) => wordsIn(`${memory.title ?? ""} ${memory.content ?? ""} ${(memory.tags ?? []).join(" ")}`)).map(foldName));
  const sentences = memories.flatMap((memory) => String(memory.content ?? "").split(/[.?!;:\n]+/).map(wordsIn));
  const plain = (word: string | undefined) => word !== undefined && /^\p{Ll}/u.test(word) && !STOPWORDS.has(word.toLowerCase());
  const askedWords = new Set(wordsIn(query).map(foldName));
  const isHeld = (name: string) => held.has(name) || [...held].some((other) => withinOneEdit(name, other));
  const capital = (word: string | undefined) =>
    word !== undefined && /^\p{Lu}\p{Ll}/u.test(word) && !STOPWORDS.has(foldName(word)) && !CALENDAR.test(foldName(word));
  return query.normalize("NFKC").split(/(?<!\b(?:Dr|Mr|Mrs|Ms|Prof))[.?!;:\n]+/).some((clause) => {
    const words = wordsIn(clause);
    return words.some((word, index) => {
      const name = foldName(word);
      const after = words[index + 1];
      if (HONORIFICS.has(name) && capital(after) && !isHeld(foldName(after!))) return true;
      if (index > 0 && capital(word) && capital(after) && !isHeld(name) && !isHeld(foldName(after!))) return true;
      if (index === 0 || !/^\p{Lu}\p{Ll}/u.test(word) || STOPWORDS.has(name) || CALENDAR.test(name)) return false;
      if (isHeld(name)) return false;
      const next = words.slice(index + 1, index + 3).find(plain)?.toLowerCase();
      const previous = words.slice(Math.max(0, index - 2), index).reverse().find(plain)?.toLowerCase();
      const sibling = (other: string | undefined) =>
        other !== undefined && /^\p{Lu}\p{Ll}/u.test(other) && !askedWords.has(foldName(other)) && !CALENDAR.test(foldName(other));
      return sentences.some((text) => text.some((other, at) =>
        next !== undefined && at > 1 && other.toLowerCase() === next && sibling(text[at - 1]) ||
          previous !== undefined && other.toLowerCase() === previous && sibling(text[at + 1])));
    });
  });
}

const QUESTION_FILLER = new Set([
  "please", "exact", "exactly", "time", "times", "whose", "whats", "who's", "what's", "where's", "when's", "how's",
  "go", "goes", "going", "happen", "happens", "happened", "much", "many", "long", "often", "thing", "things",
  "anything", "something", "everything", "anyone", "someone", "everyone", "remind", "remember", "recall", "show",
  "give", "find", "look", "currently", "usually", "right", "kind", "sort", "day", "days", "ok", "okay", "hey",
]);
const OTHER_LANGUAGE_WORDS = new Set([
  "кто", "что", "где", "куда", "откуда", "когда", "почему", "зачем", "как", "какой", "какая", "какое", "какие", "какого", "какую", "сколько",
  "чей", "чья", "чьё", "чьи", "кому", "кого", "чего", "чем", "кем", "ли", "во", "на", "за", "со", "ко", "об", "от", "до", "по", "из", "для",
  "при", "про", "над", "под", "без", "это", "этот", "эта", "эти", "тот", "та", "то", "те", "он", "она", "оно", "они", "мы", "вы", "ты",
  "мне", "нас", "нам", "вам", "их", "его", "её", "ему", "ей", "был", "была", "было", "были", "есть", "будет", "не", "же", "бы", "но", "или",
  "сейчас", "теперь", "ещё", "уже",
  "хто", "що", "де", "куди", "звідки", "коли", "чому", "навіщо", "як", "який", "яка", "яке", "які", "якого", "скільки", "чий", "чия", "чиє",
  "чиї", "чим", "ким", "чи", "та", "із", "зі", "від", "під", "це", "цей", "ця", "ці", "він", "вона", "воно", "вони", "ми", "ви", "ти", "мені",
  "їх", "його", "її", "йому", "їй", "був", "була", "було", "були", "буде", "але", "або", "зараз", "ще", "вже",
  "kto", "co", "gdzie", "dokąd", "skąd", "kiedy", "dlaczego", "czemu", "jak", "jaki", "jaka", "jakie", "jacy", "jakiej", "jakim", "który",
  "która", "które", "którzy", "którego", "której", "ile", "czyj", "czyja", "czyje", "czy", "kogo", "komu", "czego", "czym", "kim", "we",
  "na", "za", "ze", "do", "od", "po", "dla", "przy", "nad", "bez", "przez", "to", "ta", "te", "ci", "on", "ona", "ono", "oni", "one",
  "my", "wy", "ty", "ja", "mi", "mnie", "nas", "nam", "wam", "ich", "jego", "jej", "mu", "jest", "są", "był", "była", "było", "były",
  "będzie", "nie", "się", "lub", "albo", "teraz", "jeszcze", "już",
  "quem", "que", "qual", "quais", "onde", "aonde", "quando", "como", "porque", "porquê", "quanto", "quanta", "quantos", "quantas", "cujo",
  "cuja", "os", "as", "um", "uma", "uns", "umas", "do", "da", "dos", "das", "no", "na", "nos", "nas", "em", "de", "para", "com", "por",
  "pelo", "pela", "pelos", "pelas", "ao", "aos", "num", "numa", "este", "esta", "esse", "essa", "isso", "isto", "aquele", "aquela", "ele",
  "ela", "eles", "elas", "nós", "você", "vocês", "eu", "meu", "minha", "seu", "sua", "é", "são", "foi", "ser", "está", "estão", "tem",
  "têm", "há", "ou", "mas", "não", "agora", "ainda", "já",
  "vem", "vad", "var", "vart", "när", "varför", "hur", "vilken", "vilket", "vilka", "vems", "och", "på", "av", "för", "med",
  "från", "om", "hos", "en", "ett", "den", "det", "de", "dem", "han", "hon", "vi", "ni", "du", "jag", "mig", "oss", "er", "är",
  "varit", "blir", "blev", "har", "hade", "ska", "kan", "inte", "eller", "nu", "fortfarande", "redan", "som", "att",
  "sitt", "sina", "deras", "hans", "hennes",
  "hvem", "hvad", "hva", "hvor", "hvornår", "når", "hvorfor", "hvordan", "hvilken", "hvilket", "hvilke", "hvis", "og", "af", "fra",
  "ved", "hun", "dere", "jeg", "meg", "os", "været", "bliver", "havde", "hadde", "skal", "ikke", "nå", "stadig", "allerede",
  "hendes",
  "kim", "kimin", "kime", "kimi", "kimdir", "ne", "nedir", "nerede", "nereye", "nereden", "neden", "niçin", "niye", "nasıl", "hangi",
  "hangisi", "kaç", "mi", "mı", "mu", "mü", "midir", "mıdır", "mudur", "müdür", "ve", "veya", "ya", "ile", "için", "bir", "bu", "şu",
  "ki", "gibi", "daha", "şimdi", "hâlâ", "zaten", "yok", "değil", "ben", "sen", "biz", "siz", "onlar", "onun", "benim", "bizim", "sizin",
  "wer", "wen", "wem", "wessen", "wo", "wohin", "woher", "wann", "warum", "wieso", "weshalb", "wie", "welche", "welcher", "welches",
  "welchen", "wieviel", "viele", "ist", "sind", "waren", "wird", "werden", "wurde", "der", "die", "das", "dem", "des", "ein", "eine",
  "einen", "einem", "einer", "und", "oder", "aber", "nicht", "im", "am", "an", "auf", "für", "mit", "von", "vom", "zu", "zum", "zur",
  "bei", "aus", "nach", "über", "ich", "sie", "es", "wir", "ihr", "mich", "mir", "uns", "euch", "ihm", "ihn", "ihnen", "sein", "seine",
  "ihre", "haben", "hatte", "noch", "schon", "jetzt", "gerade", "denn", "dass",
  "qui", "quoi", "où", "quand", "pourquoi", "quel", "quelle", "quels", "quelles", "combien", "lequel", "laquelle", "est",
  "sont", "le", "la", "les", "un", "une", "des", "du", "au", "aux", "et", "dans", "sur", "pour", "par", "avec", "sans", "sous", "ce",
  "cet", "cette", "ces", "il", "elle", "ils", "elles", "nous", "vous", "je", "tu", "sa", "ses", "leur", "leurs", "était", "été", "ont",
  "être", "pas", "mais", "déjà", "maintenant",
  "quién", "quiénes", "qué", "dónde", "cuándo", "cómo", "cuál", "cuáles", "cuánto", "cuánta", "cuántos", "cuántas", "es", "está",
  "están", "fue", "el", "los", "las", "unos", "unas", "del", "al", "con", "sobre", "estos", "estas", "ese", "él", "ella", "ellos",
  "ellas", "nosotros", "usted", "ustedes", "yo", "tú", "su", "sus", "mis", "tiene", "tienen", "pero", "ahora", "todavía",
  "chi", "che", "cosa", "perché", "quale", "quali", "quanti", "quante", "è", "sono", "lo", "gli", "uno", "di", "della",
  "dei", "delle", "alla", "dal", "nel", "nella", "per", "tra", "fra", "questo", "questa", "quello", "quella", "lui", "lei", "loro",
  "noi", "voi", "io", "suo", "ha", "hanno", "non", "ma", "ora", "ancora", "già",
  "wie", "wat", "waar", "wanneer", "waarom", "hoe", "welke", "welk", "hoeveel", "wiens", "zijn", "het", "een", "op", "voor",
  "aan", "bij", "uit", "naar", "dit", "dat", "deze", "hij", "zij", "ze", "wij", "jij", "je", "ik", "mijn", "haar", "hun", "heeft",
  "hebben", "wordt", "werd", "nog", "ook",
].map(foldName));
const OTHER_LANGUAGE_OPENERS = new Set(["comment", "come", "dove"]);
const NUMBER_WORDS = ["zero", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve",
  "thirteen", "fourteen", "fifteen", "sixteen", "seventeen", "eighteen", "nineteen", "twenty"];
const TENS: Readonly<Record<string, string>> = { thirty: "30", forty: "40", fifty: "50", sixty: "60", seventy: "70", eighty: "80", ninety: "90", hundred: "100", thousand: "1000" };
const NO_SPACES = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u;

function termKey(word: string): string {
  const folded = foldName(word);
  if (/^\d+$/.test(folded)) return String(Number(folded));
  const number = NUMBER_WORDS.indexOf(folded);
  if (number >= 0) return String(number);
  if (TENS[folded]) return TENS[folded];
  if (folded.length > 4 && folded.endsWith("ies")) return `${folded.slice(0, -3)}y`;
  if (folded.length > 5 && folded.endsWith("ing")) return folded.slice(0, -3);
  if (folded.length > 4 && folded.endsWith("ed")) return folded.slice(0, -2);
  if (folded.length > 4 && folded.endsWith("es")) return folded.slice(0, -2);
  if (folded.length > 3 && folded.endsWith("s") && !folded.endsWith("ss")) return folded.slice(0, -1);
  return folded;
}

/** Words of the question that none of the returned memories holds, in question order and spelling, at most eight. */
export function missingQuestionTerms(query: string, memories: MemoryHit[]): string[] {
  if (memories.length === 0 || NO_SPACES.test(query)) return [];
  const joined = (text: string) => text.replace(/(\d)[,.](?=\d{3}(?!\d))/g, "$1");
  const held = new Set<string>();
  const heldFolded = new Set<string>();
  for (const memory of memories) {
    for (const word of wordsIn(joined(`${memory.title ?? ""} ${memory.content ?? ""} ${(memory.tags ?? []).join(" ")}`))) {
      held.add(termKey(word));
      heldFolded.add(foldName(word));
    }
  }
  const missing = new Map<string, string>();
  for (const [index, word] of wordsIn(joined(query)).entries()) {
    const folded = foldName(word);
    if (folded.length < 2 || STOPWORDS.has(folded) || QUESTION_FILLER.has(folded) || HONORIFICS.has(folded)) continue;
    const otherLanguage = index === 0 ? OTHER_LANGUAGE_WORDS.has(folded) || OTHER_LANGUAGE_OPENERS.has(folded) : OTHER_LANGUAGE_WORDS.has(folded) && word === word.toLowerCase();
    if (otherLanguage && !/['’]s$/.test(word)) continue;
    const key = termKey(word);
    if (missing.has(key) || held.has(key) || heldFolded.has(folded)) continue;
    if (!/^\d+$/.test(key) && [...heldFolded].some((other) => withinOneEdit(folded, other))) continue;
    missing.set(key, word.replace(/['’]s$/, ""));
    if (missing.size === 8) break;
  }
  return [...missing.values()];
}

export function buildCoverageDiagnostics(
  memories: MemoryHit[],
  messages: MessageHit[],
  options: {
    recallIntent: RecallIntent;
    requestedLimit: number;
    query?: string;
    /** The local model's recall tuning; absent on hosted deployments. */
    localTuning?: LocalRecallTuning;
    codeEvidence?: MemoryHit[];
    lenient?: boolean;
  }
): CoverageDiagnostics {
  const memoryRelevanceMax =
    memories.length > 0 && memories.some((m) => typeof m.relevance === "number")
      ? Math.max(...memories.map((m) => m.relevance ?? 0))
      : 0;

  const messageRelevanceMax =
    messages.length > 0 && messages.some((m) => typeof m.relevance === "number")
      ? Math.max(...messages.map((m) => m.relevance ?? 0))
      : 0;

  const padded = false; // ILL-245: we do not pad to limit

  let quality: "strong" | "weak" | "none";
  let note: string;

  const top = memories[0];
  const topRelevance = top?.relevance ?? 0;
  // The thresholds below are on the hosted scale, so a tuned local model is read through its scaled ranking signal.
  const topVector = (options.localTuning?.vectorScale ? top?.rankingSignals?.vectorScore : undefined) ??
    top?.vectorScore ?? top?.rankingSignals?.vectorScore ?? 0;
  const strongVectorAlone = options.localTuning?.strongVectorAlone;
  const topLexical = top?.textMatchScore ?? top?.rankingSignals?.textMatchScore ?? 0;
  const decisive = Boolean(top?.decisiveIdentifierMatch ?? top?.rankingSignals?.decisiveIdentifierMatch);
  const requestedIdentifiers = analyzeQuery(options.query ?? "");
  const requiresRequestedIdentifier = requestedIdentifiers.prNumbers.size > 0 || requestedIdentifiers.ticketIds.size > 0;
  const requestedIdentifierMatched = Boolean(top?.requestedPrTicketMatch ?? top?.rankingSignals?.requestedPrTicketMatch);
  const otherCode = options.localTuning !== undefined && topLacksAskedCode(options.query ?? "", top, options.codeEvidence ?? memories);
  const roleBar = options.localTuning?.askedRoleVectorBar;
  const roleMissing = roleBar !== undefined && topVector < roleBar && askedRoleMissing(options.query ?? "", (options.codeEvidence ?? memories).slice(0, options.lenient ? undefined : 3));
  const nameMissing = options.localTuning?.askedNames === true && !options.lenient && askedNameMissing(options.query ?? "", options.codeEvidence ?? memories);
  const timeMissing = options.localTuning?.askedNames === true && !options.lenient && askedTimeMissing(options.query ?? "", options.codeEvidence ?? memories);
  const hasStrongMemory = Boolean(top) && !otherCode && !roleMissing && !nameMissing && !timeMissing &&
    topRelevance >= RECALL_V2_CALIBRATION.strongThreshold &&
    (!requiresRequestedIdentifier || requestedIdentifierMatched) &&
    ((topLexical >= RECALL_V2_CALIBRATION.strongLexicalMinimum &&
      topVector >= RECALL_V2_CALIBRATION.strongVectorMinimum) || decisive ||
      (strongVectorAlone !== undefined && topVector >= strongVectorAlone));
  const hasAnyMemory = memories.length > 0;

  if (hasStrongMemory) {
    quality = "strong";
    note = `${memories.length} ${memories.length === 1 ? "memory" : "memories"}; max relevance ${memoryRelevanceMax.toFixed(2)}`;
  } else if (hasAnyMemory) {
    quality = "weak";
    note = `${memories.length} ${memories.length === 1 ? "memory" : "memories"}, none a sure match; max relevance ${memoryRelevanceMax.toFixed(2)}`;
    if (messages.length > 0) {
      note += `; ${messages.length} message ${messages.length === 1 ? "match" : "matches"} at ${messageRelevanceMax.toFixed(2)} — consider promoting`;
    }
    note += ". The first result can still be the right one: read it before you use it.";
  } else {
    quality = "none";
    note = messages.length > 0
      ? `No memory; ${messages.length} message ${messages.length === 1 ? "match" : "matches"} (max ${messageRelevanceMax.toFixed(2)})`
      : "No memory; no message matches";
  }

  return {
    quality,
    memoryRelevanceMax,
    messageRelevanceMax,
    padded,
    note,
    relevanceFloor: RECALL_V2_CALIBRATION.relevanceFloor,
    vectorFloor: RECALL_V2_CALIBRATION.vectorFloor,
    strongThreshold: RECALL_V2_CALIBRATION.strongThreshold,
    injectScoreThreshold: RECALL_V2_CALIBRATION.injectScoreThreshold,
  };
}

/**
 * Build promotion candidates from message matches.
 * Emits candidates when:
 * - message score >= PROMOTION_MESSAGE_SCORE (0.70)
 * - no kept memory has relevance >= 0.50 for that attribute
 */
export function buildPromotionCandidates(
  memories: MemoryHit[],
  messages: MessageHit[],
  options: {
    recallIntent: RecallIntent;
    query: string;
  }
): PromotionCandidate[] {
  const candidates: PromotionCandidate[] = [];

  // Only promote on personal_attribute intent
  if (options.recallIntent !== "personal_attribute") {
    return candidates;
  }

  // AC5: If any memory is strong (relevance >= 0.5), suppress all promotions
  // The assumption is that a strong memory covers the query adequately
  const hasStrongMemory = memories.some((m) => (m.relevance ?? 0) >= 0.5);
  if (hasStrongMemory) {
    return candidates;
  }

  for (const message of messages) {
    if (message.score < PROMOTION_MESSAGE_SCORE) {
      continue;
    }

    // Extract attributes from subjects
    const attributes = message.subjects ?? [];
    if (attributes.length === 0) {
      continue;
    }

    for (const attribute of attributes) {
      // If we reach here, hasStrongMemory is false, so reason is no_memory_for_attribute
      const reason = "no_memory_for_attribute";

      // Heuristic: if attribute is BMR, age, height, weight → person, else fact
      const suggestedCategory = ["bmr", "age", "height", "weight", "birthday"].includes(
        attribute.toLowerCase()
      )
        ? "person"
        : "fact";

      candidates.push({
        messageId: message.messageId,
        score: message.score,
        reason,
        suggestedCategory,
        attribute,
      });
    }
  }

  return candidates.slice(0, 5); // Limit to 5 candidates
}

/**
 * Apply cross-person filter for personal_attribute intent.
 * Drops messages that mismatch the account holder unless query names that person.
 * Returns filtered messages and count of dropped messages.
 */
export function applyCrossPersonFilter(
  messages: MessageHit[],
  options: {
    recallIntent: RecallIntent;
    query: string;
    accountHolderName?: string;
    knownPersonNames?: readonly string[];
  }
): { filtered: MessageHit[]; suppressedCount: number } {
  // Only apply on personal_attribute intent
  if (options.recallIntent !== "personal_attribute") {
    return { filtered: messages, suppressedCount: 0 };
  }
  if (!options.accountHolderName?.trim()) return { filtered: messages, suppressedCount: 0 };

  const query = options.query.toLowerCase();
  const holderTokens = new Set((options.accountHolderName ?? "").toLowerCase().split(/[^a-z0-9]+/).filter(Boolean));
  const otherPersons = [...new Set((options.knownPersonNames ?? [])
    .map((name) => name.trim().toLowerCase())
    .filter((name) => /^[a-z][a-z'-]*$/.test(name) && !holderTokens.has(name)))];
  if (otherPersons.length === 0) return { filtered: messages, suppressedCount: 0 };

  const queryNames = otherPersons.filter((name) => containsPersonToken(query, name));

  // If query names someone specific, keep messages about them
  if (queryNames.length > 0) {
    const filtered = messages.filter((msg) => {
      return queryNames.some((person) => containsPersonToken(msg.content, person));
    });
    return { filtered, suppressedCount: messages.length - filtered.length };
  }

  const filtered = messages.filter((msg) => {
    return !otherPersons.some((person) => containsPersonToken(msg.content, person));
  });

  return { filtered, suppressedCount: messages.length - filtered.length };
}

function containsPersonToken(text: string, person: string): boolean {
  const escaped = person.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`(?:^|[^a-z0-9])${escaped}(?=$|[^a-z0-9])`, "i").test(text);
}
