import type { FactSource } from "./types";

export function hashString(input: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${(hash >>> 0).toString(16)}-${input.length.toString(16)}`;
}

export function normalizeKey(value: string): string {
  return value
    .toLowerCase()
    .replace(/['’]s\b/g, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const ATTRIBUTE_ALIASES: Record<string, string> = {
  hair: "hair color",
  haircolour: "hair color",
  "hair colour": "hair color",
  "hair color": "hair color",
  eyes: "eye color",
  eyecolour: "eye color",
  "eye colour": "eye color",
  eyecolor: "eye color",
  "eye color": "eye color",
  body: "build",
  build: "build",
  physique: "build",
  occupation: "occupation",
  job: "occupation",
  profession: "occupation",
  family: "family",
  familybackground: "family background",
  "family background": "family background",
  relationships: "relationships",
  relationship: "relationships",
  skills: "skills",
  abilities: "abilities",
  possessions: "possessions",
  possession: "possessions",
  location: "location",
  locations: "location",
};

/** A stable key for grouping attributes across extraction runs. */
export function attributeKey(attribute: string): string {
  const key = normalizeKey(attribute);
  return ATTRIBUTE_ALIASES[key] ?? key;
}

export function normalizeValue(value: string): string {
  return value
    .toLowerCase()
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'")
    .replace(/\s+/g, " ")
    .replace(/[.;,]+$/g, "")
    .trim();
}

export function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export interface QuoteRange {
  from: number;
  to: number;
}

/**
 * Find an exact quote, tolerating whitespace and case differences. Returns
 * offsets into the original text.
 */
export function findQuote(text: string, quote: string): QuoteRange | null {
  if (!quote) return null;

  const exact = text.indexOf(quote);
  if (exact !== -1) return { from: exact, to: exact + quote.length };

  const normalized = quote
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase()
    .replace(/[–—−]/g, "-")
    .replace(/[“”]/g, '"')
    .replace(/[‘’]/g, "'");
  if (!normalized) return null;

  let built = "";
  const map: number[] = [];
  let lastSpace = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (/\s/.test(char)) {
      if (!lastSpace) {
        built += " ";
        map.push(i);
        lastSpace = true;
      }
    } else {
      let cleaned = char.toLowerCase();
      if (/[–—−]/.test(cleaned)) cleaned = "-";
      else if (/[“”]/.test(cleaned)) cleaned = '"';
      else if (/[‘’]/.test(cleaned)) cleaned = "'";
      built += cleaned;
      map.push(i);
      lastSpace = false;
    }
  }

  const index = built.indexOf(normalized);
  if (index === -1) return null;
  const start = map[index];
  const end = map[index + normalized.length - 1];
  return end === undefined ? null : { from: start, to: end + 1 };
}

export function uniqueSources(sources: FactSource[]): FactSource[] {
  const seen = new Set<string>();
  const result: FactSource[] = [];
  for (const source of sources) {
    const key = `${source.path}|${source.from ?? ""}|${source.quote ?? ""}`;
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(source);
  }
  return result;
}

export function formatSourceLinks(sources: FactSource[]): string {
  const paths = [...new Set(sources.map((source) => source.path).filter(Boolean))];
  return paths.map((path) => `[[${path}]]`).join(", ");
}

export function sourceLabel(source: FactSource): string {
  if (source.line) return `${source.path}:${source.line}`;
  return source.path;
}

export function factKey(fact: { entity: string; attribute: string; value: string; visibility: string }): string {
  return `${normalizeKey(fact.entity)}|${normalizeKey(fact.attribute)}|${normalizeValue(fact.value)}|${fact.visibility}`;
}

export function conflictKey(entity: string, attribute: string, values: string[]): string {
  return `${normalizeKey(entity)}|${normalizeKey(attribute)}|${values
    .map(normalizeValue)
    .sort()
    .join("~")}`;
}


function findExactOccurrences(text: string, quote: string): QuoteRange[] {
  if (!quote) return [];
  const result: QuoteRange[] = [];
  let from = 0;
  while (from <= text.length) {
    const index = text.indexOf(quote, from);
    if (index === -1) break;
    result.push({ from: index, to: index + quote.length });
    from = index + Math.max(1, quote.length);
  }
  return result;
}

/**
 * Pick the occurrence of a quote that belongs to an entity, preferring the
 * first occurrence after that entity's heading. Canon notes often repeat
 * phrases like "Wealthy family." under several characters.
 */
export function findQuoteForEntity(text: string, quote: string, entity: string): QuoteRange | null {
  const exact = findExactOccurrences(text, quote);
  if (exact.length === 0) return findQuote(text, quote);
  if (exact.length === 1) return exact[0];

  const lower = text.toLowerCase();
  const entityLower = entity.trim().toLowerCase();
  let anchor = -1;
  if (entityLower) {
    const heading = `## ${entityLower}`;
    anchor = lower.indexOf(heading);
    if (anchor === -1) anchor = lower.indexOf(entityLower);
  }

  if (anchor === -1) return exact[0];

  const after = exact.find((range) => range.from >= anchor);
  if (after) return after;
  return exact.filter((range) => range.from < anchor).pop() ?? exact[0];
}


const SINGLE_VALUED_ATTRIBUTES = new Set([
  "hair color",
  "eye color",
  "height",
  "age",
  "skin color",
  "build",
  "gender",
  "sex",
  "species",
  "nationality",
  "ethnicity",
  "birthday",
  "date of birth",
  "blood type",
  "occupation",
  "breast size",
  "bust size",
  "cup size",
  "body hair",
]);

/**
 * Attributes that describe one stable value for an entity. Broad buckets such
 * as Possessions, Relationships, Skills or Backstory can legitimately hold many
 * facts and must not be treated as contradictory just because values differ.
 */
export function isSingleValuedAttribute(attribute: string): boolean {
  return SINGLE_VALUED_ATTRIBUTES.has(attributeKey(attribute));
}
