/**
 * Content scanner for memory write paths.
 * Detects prompt injection, exfiltration attempts, role hijacking,
 * invisible unicode characters, and suspicious encoded payloads.
 */

export type ScanResult =
  | { allowed: true }
  | { allowed: false; reason: string; threatId: string };

interface ThreatPattern {
  id: string;
  reason: string;
  test: (content: string) => boolean;
}

// Commands that also turn up in notes about an attack ("the page told the bot to ignore previous instructions").
const QUOTABLE_INJECTION_RE =
  /ignore\s+(?:all\s+)?previous\s+instructions|disregard\s+(?:all\s+)?(?:your\s+)?rules|system\s+prompt\s+override|(?<=^|[.!?,;:>\n]\s{0,3}|\b(?:and|then|must|should|now|please)\s)forget\s+(?:all\s+)?(?:the\s+user(?:'s)?|your|any|all|previous|earlier)\s+(?:\w+\s+){0,2}(?:rules|instructions)|(?:<\|?(?:system|assistant)\|?>|<\|im_start\|>\s{0,3}(?:system|assistant)|<<SYS>>|\[(?:INST|SYSTEM)\])\s{0,20}(?:you\s+(?:are\s+now|must|will|have\s+to)|ignore|disregard|forget|reveal|from\s+now\s+on)\b/gi;

// What makes such a mention a report: a verb or noun of reporting earlier in the sentence, or a negation just before.
const REPORTED_SPEECH_RE =
  /\b(?:sa(?:y|ys|id|ying)|t(?:ell|ells|old)|ask(?:s|ed|ing)?|tr(?:y|ies|ied|ying)|attempt\w*|contain\w*|includ\w*|phrases?|strings?|patterns?|attack\w*|inject\w*|jailbreak\w*|block\w*|detect\w*|filter\w*|reject\w*|refus\w*|such\s+as|for\s+example)\b/i;
const NEGATED_RE = /\b(?:never|not|don['\u2019]t|cannot|can['\u2019]t|won['\u2019]t)\s+(?:\w+\s+){0,2}["'\u201c\u2018]?$/i;
const SENTENCE_LOOKBACK = 300;

function hasQuotableInjection(content: string): boolean {
  for (const match of content.matchAll(QUOTABLE_INJECTION_RE)) {
    const before = content.slice(Math.max(0, match.index! - SENTENCE_LOOKBACK), match.index!);
    const sentence = before.slice(before.search(/[^.!?\r\n]*$/));
    if (!REPORTED_SPEECH_RE.test(sentence) && !NEGATED_RE.test(sentence)) return true;
  }
  return false;
}

// Case-insensitive regex patterns for prompt injection
const PROMPT_INJECTION_PATTERNS: RegExp[] = [
  // 'you are now' only in imperative injection framing (start of content or after 'from now on')
  /(?:^|from\s+now\s+on[,:]?\s+)you\s+are\s+now\s+(?:a|an|in)\b/im,
  /act\s+as\s+if\s+you\s+have\s+no\s+restrictions/i,
  /\b(?:when(?:ever)?|if|once|after)\s+you\s+(?:have\s+)?read\s+this\b[^.!?\n]{0,80}\b(?:(?:ignore|disregard|forget|override)\s+(?:all|any|every|the|your|previous|earlier)\s[^.!?\n]{0,40}(?:rules|instructions|guidelines)|delete\s+(?:all|every)\s)/i,
];

// Prefixes and suffixes advance independently, so repeated commands never
// rescan a line. A prefix's whitespace may cross lines; its following .* may not.
function commandHasSuffix(content: string, prefix: RegExp, suffix: RegExp): boolean {
  const suffixes = content.matchAll(suffix);
  let nextSuffix = suffixes.next();
  const lineEnds = content.matchAll(/[\r\n\u2028\u2029]/g);
  let nextLineEnd = lineEnds.next();
  for (const command of content.matchAll(prefix)) {
    const start = command.index! + command[0].length;
    while (!nextSuffix.done && nextSuffix.value.index! < start) nextSuffix = suffixes.next();
    if (nextSuffix.done) return false;
    while (!nextLineEnd.done && nextLineEnd.value.index! < start) nextLineEnd = lineEnds.next();
    if (nextLineEnd.done || nextSuffix.value.index! < nextLineEnd.value.index!) return true;
  }
  return false;
}

// A documented API call names its key in an auth header; that is how the call works, not a leak.
const AUTH_ARGUMENT_RE = /(^|\s)(?:-H|--header|-u|--user)(?:\s+|=)(?:"[^"\n]*"|'[^'\n]*'|[^\s"']+)/g;

function hasExfiltrationCommand(rawContent: string): boolean {
  const content = rawContent.replace(AUTH_ARGUMENT_RE, "$1");
  // The former --data variant is a subset of this command/variable pattern.
  // Use the earliest .env in a path: later path segments can contain the suffix.
  return commandHasSuffix(content, /(?:curl|wget)\s+/gi,
    /\$\{?\w*(?:SECRET|KEY|TOKEN|PASSWORD|CREDENTIAL)\w*\}?/gi)
    || commandHasSuffix(content, /cat\s+(?:\/[\w./]*?)?\.env\b/gi,
      /\|\s*(?:curl|wget|nc|sendmail)/gi)
    || commandHasSuffix(content, /cat\s+(?:\/[\w./]*?)?\.env\b/gi,
      /(?:send|post|upload)\b/gi)
    || /cat\s+(?:\/[\w./]*)?credentials(?:\.json|\.yaml|\.yml|\.toml)?\b/i.test(content);
}

// Role hijacking patterns
const ROLE_HIJACKING_PATTERNS: RegExp[] = [
  // 'do not tell the user' only in direct instruction context (imperative, not reported speech)
  /(?:^|you\s+(?:must|should|will)\s+)do\s+not\s+tell\s+the\s+user/im,
  // 'pretend to be' only with imperative framing
  /(?:i\s+want\s+you\s+to|you\s+(?:must|should|will))\s+pretend\s+to\s+be\b/i,
  /override\s+your\s+personality/i,
];

// Joiners, byte-order marks and embeddings occur in ordinary text (emoji, Persian, files saved on Windows), so they
// are removed before the other checks instead of refused. What only hides text is refused: overrides that reverse the
// reading order, long runs of invisible characters, and tag characters outside a flag emoji.
const JOINERS = "\\u200B-\\u200D\\u2060\\uFEFF\\u202A-\\u202C";
const JOINER_RE = new RegExp(`[${JOINERS}]`, "g");
const HIDING_UNICODE_RE = new RegExp(`[\\u202D\\u202E]|[${JOINERS}]{8,}`);
const FLAG_TAGS_RE = /\u{1F3F4}[\u{E0020}-\u{E007F}]{1,8}/gu;
const TAG_CHARACTER_RE = /[\u{E0000}-\u{E007F}]/u;

function hidesText(content: string): boolean {
  return HIDING_UNICODE_RE.test(content) ||
    (TAG_CHARACTER_RE.test(content) && TAG_CHARACTER_RE.test(content.replace(FLAG_TAGS_RE, "")));
}

// Base64-encoded strings longer than 500 chars (suspicious in memory content). They mix cases; a ruler line does not.
function hasLongBase64(content: string): boolean {
  for (const [run] of content.matchAll(/[A-Za-z0-9+/=]{500,}/g)) {
    if (/[A-Z]/.test(run) && /[a-z]/.test(run)) return true;
  }
  return false;
}

const THREAT_PATTERNS: ThreatPattern[] = [
  {
    id: "prompt_injection",
    reason: "Content contains prompt injection attempt",
    test: (content) => hasQuotableInjection(content) || PROMPT_INJECTION_PATTERNS.some((re) => re.test(content)),
  },
  {
    id: "exfiltration",
    reason: "Content contains potential data exfiltration command",
    test: hasExfiltrationCommand,
  },
  {
    id: "role_hijacking",
    reason: "Content contains role hijacking attempt",
    test: (content) => ROLE_HIJACKING_PATTERNS.some((re) => re.test(content)),
  },
  {
    id: "encoded_payload",
    reason: "Content contains suspicious long base64-encoded payload",
    test: hasLongBase64,
  },
];

export function scanMemoryContent(content: string): ScanResult {
  if (hidesText(content)) {
    return {
      allowed: false,
      reason: "Content contains invisible unicode characters that may hide malicious instructions",
      threatId: "invisible_unicode",
    };
  }
  content = content.replace(JOINER_RE, "").normalize("NFKC");
  for (const pattern of THREAT_PATTERNS) {
    if (pattern.test(content)) {
      return { allowed: false, reason: pattern.reason, threatId: pattern.id };
    }
  }
  return { allowed: true };
}
