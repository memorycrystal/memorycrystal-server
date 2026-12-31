const SECRET_KEY_NAME = String.raw`(?!(?:[A-Za-z0-9_-]{0,64}token[A-Za-z0-9_-]{0,64}count[A-Za-z0-9_-]{0,64})\b)(?:[A-Za-z0-9_-]{0,64}(?:api[_-]?key|apiKey|token|access[_-]?token|accessToken|refresh[_-]?token|refreshToken|id[_-]?token|idToken|auth[_-]?token|authToken|secret|client[_-]?secret|clientSecret|password|passwd|private[_-]?key|privateKey)[A-Za-z0-9_-]{0,64})`;

// A credential written as a sentence: "the wifi password is ...", "the login for the router is now ...". The value must look
// like a secret: 6 or more characters without a space, with a digit or a symbol, and not a number with a unit, a date, a
// path, an address or a host name.
const SECRET_IN_PROSE = String.raw`\b((?:pass(?:word|code|phrase|wd)?|pwd|login|api key|access key|secret key|token|secret|mot de passe|contrase(?:ñ|n\u0303?)a|passwort|has(?:ł|l)o|senha|wachtwoord|l(?:ö|o\u0308?)senord|adgangskode|passord|kennwort|palavra[- ]passe|parola d['’]ordine)(?:\s(?:for|of|to|on|at|in|du|de|pour)(?:\s[^\s:=]{1,30}){1,4}?)?(?:\s(?:is|was|est)(?:\s(?:now|currently|still))?|(?:\s(?:is|was|has been))?\s(?:changed|set|reset|updated)\sto|\s?[:=])\s["'\x60]?)`
  + String.raw`(?![^\s[]{0,64}\[REDACTED|\d+-?[a-z]+\b|\d{4}-\d\d|[~.]{0,2}/|[a-z]{2,10}://|[^\s@]{1,64}@[^\s@]{1,64}\.[a-z]|(?:[a-z0-9-]{1,63}\.){1,5}[a-z]{2,10}\b(?!\S*[!$%^&*]))`
  + String.raw`(?=[^\s]{0,64}[A-Za-z])(?=[^\s]{0,64}(?:[0-9]|[!@#$%^&*+=?][^\s.,;:!?"')]))[^\s"'\x60]{5,200}[^\s"'\x60.,)]`;

const SECRET_PATTERNS: Array<[RegExp, string]> = [
  [/-{5}BEGIN [A-Z ]{0,40}PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [A-Z ]{0,40}PRIVATE KEY-{5}|$)/g, "[REDACTED_PRIVATE_KEY]"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "[REDACTED_AWS_KEY]"],
  [/\b[rs]k_(?:live|test)_[A-Za-z0-9]{10,}/g, "[REDACTED_STRIPE_KEY]"],
  [/\bxox[a-z]-[A-Za-z0-9-]{10,}/g, "[REDACTED_SLACK_TOKEN]"],
  [/\bAIza[A-Za-z0-9_-]{30,}/g, "[REDACTED_GOOGLE_KEY]"],
  [/(\b[a-z][a-z0-9+.-]{1,20}:\/\/[^\s:@/]{0,100}:)[^\s@/]{1,200}(?=@)/gi, "$1[REDACTED]"],
  [/Bearer\s+[A-Za-z0-9+/_=.-]{8,}/gi, "Bearer [REDACTED]"],
  [/\bsk-(?:proj-)?[A-Za-z0-9_-]{10,}\b/g, "sk-[REDACTED]"],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, "github_pat_[REDACTED]"],
  [/\bgh[pousr]_[A-Za-z0-9_]{10,}\b/g, "ghp_[REDACTED]"],
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]*\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_JWT]"],
  [new RegExp(`([?&]${SECRET_KEY_NAME}=)[^&\\s]+`, "gi"), "$1[REDACTED]"],
  [new RegExp(`(\\b["']?${SECRET_KEY_NAME}["']?\\s*=\\s*)(?:"[^"]*"|'[^']*'|(?:[^"',\\s}\\n]|[,}](?!\\s|["']|$|[A-Za-z0-9_-]{1,64}["']?\\s?[:=]))+)`, "gi"), "$1[REDACTED]"],
  [new RegExp(`(\\b["']?(?!(?![A-Za-z0-9_-]{0,64}(?:pass|secret|private))[A-Za-z0-9_-]{0,64}(?:token|api[_-]?key)["']?\\s{0,4}:\\s{0,4}[a-z]{1,40} [a-z])${SECRET_KEY_NAME}["']?\\s*:(?!\\s*(?:must|should|needs? to|has to|have to|they)\\s+[a-z])\\s*)(?:"[^"]*"|'[^']*'|(?:[^,}\\n.!]|[.!](?!\\s)|[,}](?!\\s|["']|$|[A-Za-z0-9_-]{1,64}["']?\\s?[:=]))+!*)`, "gi"), "$1[REDACTED]"],
  [new RegExp(SECRET_IN_PROSE, "gi"), "$1[REDACTED]"],
];

export function redactSecrets(text: string): string {
  const normalizedText = typeof text === "string" ? text : "";
  return SECRET_PATTERNS.reduce((current, [pattern, replacement]) => current.replace(pattern, replacement), normalizedText);
}

/** Says that a memory just saved reads back masked, so a rule about passwords is not lost without anyone noticing. */
export function maskedOnReadWarning(masked: string[]): string | undefined {
  if (masked.length === 0) return undefined;
  const named = masked.length === 1 ? masked[0] : `${masked.slice(0, -1).join(", ")} and ${masked[masked.length - 1]}`;
  return `Part of the ${named} looks like a password, key or token, so agents read ${REDACTED_VALUE} ` +
    "in its place. If it is not a secret, reword it (for example without the colon). If it is, keep it in a password manager.";
}

// The literal text each rule writes in place of a secret, with capture-group
// references ($1) dropped: "Bearer [REDACTED]", "sk-[REDACTED]", "[REDACTED]", ...
const REDACTION_PLACEHOLDERS = Array.from(
  new Set(SECRET_PATTERNS.map(([, replacement]) => replacement.replace(/\$\d+/g, ""))),
);

// The value the key-name rules (`password=...`, `"apiKey": ...`) leave behind.
export const REDACTED_VALUE = "[REDACTED]";

/**
 * True when `text` contains a placeholder that redactSecrets writes. Agent
 * reads return redacted text, so a write carrying one is most likely a
 * read-modify-write that would overwrite the stored secret (ILL-328).
 */
export function containsRedactionPlaceholder(text: unknown): boolean {
  return typeof text === "string" && REDACTION_PLACEHOLDERS.some((placeholder) => text.includes(placeholder));
}

const SECRET_KEY_NAME_ONLY = new RegExp(String.raw`\b${SECRET_KEY_NAME}$`, "i");

/**
 * True when a structured key (a JSON object key) is one whose value the
 * key-name rules above redact in flat text, e.g. `password` or `apiKey`, but
 * not `tokenCount`.
 */
export function isSecretKeyName(name: string): boolean {
  return SECRET_KEY_NAME_ONLY.test(name);
}
