// Code Mode tool catalogue lookup (ILL-1623).
// Edit this file, then run `node scripts/generate-mcp-tool-catalogue.mjs`, which
// copies it into mcp-server and packages/mcp-server. Each package pairs it with
// its own codeModeCatalogue.generated.ts, which lists only the methods that
// package's server registers. Hybrid tool mode (codemode/hybrid.ts, ILL-1625) serves it.

export type CatalogueMethod = {
  /** SDK method name, e.g. "recall". */
  method: string;
  /** Classic MCP tool name, e.g. "crystal_recall". */
  tool: string;
  /** First sentence of the tool description. */
  summary: string;
  /** e.g. "recall(args: RecallArgs): Promise<RecallResult>". */
  signature: string;
  /** Sorted lowercase search terms from the name, description, parameter names and codeModeMethods.json keywords. */
  terms: string[];
  /** Shared types the declaration references, dependencies included. */
  types: string[];
  /** Args type and CrystalMethods member. Valid TypeScript once `types` are in scope. */
  declaration: string;
};

export type ToolCatalogue = {
  server: "local" | "hosted";
  /** Sorted by method. */
  methods: CatalogueMethod[];
  /** Shared type declarations in dependency-safe order. */
  types: { name: string; text: string }[];
};

export type CatalogueMatch = { method: string; signature: string; summary: string; score: number };

export type CatalogueSearchResult =
  | { mode: "exact"; methods: string[]; declaration: string }
  | { mode: "keyword"; matches: CatalogueMatch[]; unknown: string[] };

const STOP_WORDS = new Set([
  "a", "about", "an", "and", "are", "as", "be", "by", "can", "did", "do", "does", "for", "from", "have", "how", "in",
  "is", "it", "its", "me", "my", "of", "on", "or", "our", "the", "this", "that", "to", "us", "use", "was", "we", "were",
  "what", "when", "with", "without",
]);

/** Lowercase words of `text`, split at non-alphanumerics and camelCase boundaries, without stop words. */
export function catalogueTerms(text: string): string[] {
  return text
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((word) => word.length > 1 && !STOP_WORDS.has(word));
}

const NAME_LIKE = /^(?:crystal_[a-z0-9_]+|[a-z][a-z0-9]*[A-Z][A-Za-z0-9]*)$/;

function methodsByName(catalogue: ToolCatalogue): Map<string, CatalogueMethod> {
  const byName = new Map<string, CatalogueMethod>();
  for (const entry of catalogue.methods) {
    byName.set(entry.method, entry);
    byName.set(entry.tool, entry);
  }
  return byName;
}

/**
 * Self-contained TypeScript for the named methods: every shared type they
 * reference once, then each method, then `declare const crystal`. Names are SDK
 * methods or classic tool names; names this server does not offer are returned
 * in `unknown` and contribute nothing.
 */
export function declarationsFor(catalogue: ToolCatalogue, names: string[]) {
  const byName = methodsByName(catalogue);
  const picked: CatalogueMethod[] = [];
  const unknown: string[] = [];
  for (const name of names) {
    const entry = byName.get(name);
    if (!entry) {
      if (!unknown.includes(name)) unknown.push(name);
    } else if (!picked.includes(entry)) {
      picked.push(entry);
    }
  }
  if (picked.length === 0) return { methods: [] as string[], unknown, declaration: "" };
  const needed = new Set(picked.flatMap((entry) => entry.types));
  const declaration = [
    ...catalogue.types.filter((type) => needed.has(type.name)).map((type) => type.text),
    ...picked.map((entry) => entry.declaration),
    "declare const crystal: CrystalMethods;",
  ].join("\n");
  return { methods: picked.map((entry) => entry.method), unknown, declaration };
}

/**
 * Rank methods by keyword. Each query word a method matches adds 8, so covering
 * more words always wins, plus 4 for a name word, 2 for part of the name, or 1
 * for a description or parameter term. Ties sort by method name.
 */
export function rankCatalogue(catalogue: ToolCatalogue, query: string, limit = 5): CatalogueMatch[] {
  const words = [...new Set(catalogueTerms(query))];
  const matches: CatalogueMatch[] = [];
  for (const entry of catalogue.methods) {
    const nameParts = catalogueTerms(entry.method);
    let score = 0;
    for (const word of words) {
      let weight = 0;
      if (nameParts.includes(word)) weight = 4;
      else if (entry.method.toLowerCase().includes(word)) weight = 2;
      else if (entry.terms.includes(word)) weight = 1;
      else if (word.length >= 4 && entry.terms.some((term) => term.startsWith(word))) weight = 1;
      if (weight > 0) score += 8 + weight;
    }
    if (score > 0) matches.push({ method: entry.method, signature: entry.signature, summary: entry.summary, score });
  }
  matches.sort((a, b) => b.score - a.score || (a.method < b.method ? -1 : a.method > b.method ? 1 : 0));
  return matches.slice(0, Math.max(0, limit));
}

/**
 * One search entry point. A query made only of method names (e.g. "recall trace")
 * returns their declarations. Anything else is a keyword search; name-like words
 * this server does not offer are listed in `unknown`.
 */
export function searchCatalogue(catalogue: ToolCatalogue, query: string, limit = 5): CatalogueSearchResult {
  const words = query.split(/[\s,]+/).filter(Boolean);
  const byName = methodsByName(catalogue);
  if (words.length > 0 && words.every((word) => byName.has(word))) {
    const { methods, declaration } = declarationsFor(catalogue, words);
    return { mode: "exact", methods, declaration };
  }
  const unknown = [...new Set(words.filter((word) => NAME_LIKE.test(word) && !byName.has(word)))];
  return { mode: "keyword", matches: rankCatalogue(catalogue, query, limit), unknown };
}

/** Compact text for a search result: declarations, or one line per match. */
export function formatCatalogueSearch(result: CatalogueSearchResult): string {
  if (result.mode === "exact") return result.declaration;
  const lines = result.matches.map((match) => `${match.signature} // ${match.summary}`);
  if (result.unknown.length > 0) lines.push(`// Not available on this server: ${result.unknown.join(", ")}`);
  if (result.matches.length === 0) lines.push("// No matching methods.");
  return lines.join("\n");
}
