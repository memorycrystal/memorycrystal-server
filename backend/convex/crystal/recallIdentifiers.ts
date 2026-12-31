const DASHES = /[\p{Pd}\u2212]/gu;
const CURRENCY = "(?:USD|EUR|GBP|CAD|AUD|NZD|CHF|JPY|CNY|SEK|NOK|DKK|PLN|CZK|HUF|INR|BRL|MXN|ZAR|HKD|SGD|KRW)";
const IDENTIFIER = new RegExp(String.raw`(?<![\p{L}\p{N}_./:,\p{Sc}-])(?<!(?:(?<![\p{L}\p{N}])(?:${CURRENCY}|version|ver\.?)|\p{Sc})\s?)(?:(?:\p{L}+|\p{N}+)-\p{N}+|\p{N}{5,}(?!\s?(?:${CURRENCY}(?![\p{L}\p{N}])|\p{Sc})))(?![\p{L}\p{N}_%\p{Sc}]|[-./:,][\p{L}\p{N}])`, "giu");

function isRangeOrDate(id: string): boolean {
  const [first, second] = id.split("-");
  if (second === undefined || !/^\d+$/.test(first)) return false;
  if (first.length + second.length < 5) return true;
  if (/^(?:19|20)\d\d$/.test(first) && /^(?:0[1-9]|1[0-2])$/.test(second)) return true;
  const year = /^(?:19|20)\d\d$/.test(first);
  if (year && /^(?:19|20)\d\d$/.test(second) && Number(second) > Number(first)) return true;
  const end = Number(year && second.length === 2 ? first.slice(0, 2) + second : second);
  if (end <= Number(first)) return false;
  return year && end - Number(first) <= 10 || /[05]$/.test(first) && /[05]$/.test(second);
}

/** Record numbers in a text, upper-cased: "R-5508", "2026-118", "77142"; not dates, ranges, amounts or versions. */
export function identifiersIn(text: string): string[] {
  return (text.normalize("NFKC").replace(DASHES, "-").match(IDENTIFIER) ?? []).map((id) => id.toUpperCase()).filter((id) => !isRangeOrDate(id));
}

/** "R-5508" and "R-5580" share a shape; "R-55", "Q-5508" and "2026-118" do not. */
export function identifierShape(id: string): string {
  const dash = id.indexOf("-");
  return `${dash < 0 ? "" : id.slice(0, dash)}|${id.replace(/\p{L}/gu, "A").replace(/\p{N}/gu, "9")}`;
}
