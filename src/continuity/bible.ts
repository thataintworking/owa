import {
  CATEGORY_ORDER,
  VISIBILITIES,
  type Fact,
  type FactKind,
  type Visibility,
} from "./types";
import { factKey, formatSourceLinks, hashString } from "./util";

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function asVisibility(value: string): Visibility | null {
  const normalized = value.toLowerCase();
  return (VISIBILITIES as string[]).includes(normalized) ? (normalized as Visibility) : null;
}

function asKind(value: unknown): FactKind {
  const allowed: FactKind[] = ["state", "change", "relationship", "event", "world-rule", "other"];
  return typeof value === "string" && (allowed as string[]).includes(value)
    ? (value as FactKind)
    : "state";
}

function parseBullet(text: string): { attribute: string; value: string } {
  const labelled = /^\*\*(.+?)\*\*\s*:?\s*(.*)$/.exec(text);
  if (labelled) {
    const attribute = labelled[1].trim().replace(/:$/, "");
    const value = labelled[2].trim();
    if (value) return { attribute, value };
  }
  return { attribute: "general", value: text.trim() };
}

function extractLinks(text: string): string[] {
  const links: string[] = [];
  const regex = /\[\[([^\u005d|#]+)(?:[#|][^\u005d]*)?]]/g;
  for (const match of text.matchAll(regex)) {
    const path = match[1].trim();
    if (path && !links.includes(path)) links.push(path);
  }
  return links;
}

/**
 * Parse the generated Story Bible format. Facts live in callouts such as
 * `> [!canon]`, with one bullet per fact. Bullets without a bold label are
 * treated as a general fact; bullets outside a callout are ignored unless
 * they have a bold label.
 */
export function parseStoryBible(content: string, biblePath: string): Fact[] {
  const lines = content.split(/\r?\n/);
  const facts: Fact[] = [];
  let category = "";
  let entity = "";
  let visibility: Visibility | null = null;
  let inCallout = false;

  const addFact = (rawText: string, vis: Visibility, fromCallout: boolean) => {
    const links = extractLinks(rawText);
    const cleaned = rawText
      .replace(/\s+—\s+\[\[[^\u005d]+]](?:[,\s]+\[\[[^\u005d]+]])*\s*$/, "")
      .replace(/\[\[[^\u005d]+]]/g, "")
      .replace(/\s{2,}/g, " ")
      .trim();
    const parsed = parseBullet(cleaned);
    if (!parsed.value) return;
    if (!fromCallout && parsed.attribute === "general") return;
    if (!entity) return;

    const effectiveCategory = category && category !== "Story Bible" ? category : "Characters";
    const sources = links.length > 0
      ? links.map((path) => ({ path, quote: parsed.value }))
      : [{ path: biblePath, quote: parsed.value }];

    facts.push({
      id: `bible-${hashString(`${effectiveCategory}|${entity}|${parsed.attribute}|${parsed.value}|${vis}`)}`,
      category: effectiveCategory,
      entity,
      attribute: parsed.attribute,
      value: parsed.value,
      visibility: vis,
      kind: vis === "planned" ? "change" : "state",
      confidence: 1,
      sources,
    });
  };

  for (const line of lines) {
    const header = /^#\s+(.+?)\s*$/.exec(line);
    if (header) {
      category = header[1].trim();
      entity = "";
      visibility = null;
      inCallout = false;
      continue;
    }

    const subheader = /^##\s+(.+?)\s*$/.exec(line);
    if (subheader) {
      entity = subheader[1].trim();
      visibility = null;
      inCallout = false;
      continue;
    }

    const callout = /^>\s*\[!([^\u005d]+)]/.exec(line);
    if (callout) {
      inCallout = true;
      visibility = asVisibility(callout[1].trim());
      continue;
    }

    if (line.startsWith(">")) {
      if (!inCallout || visibility === null) continue;
      const bullet = /^>\s*[-*]\s+(.+)$/.exec(line);
      if (bullet) addFact(bullet[1], visibility, true);
      continue;
    }

    // A non-quoted line ends the current callout.
    inCallout = false;
    visibility = null;

    const bullet = /^[-*]\s+(.+)$/.exec(line);
    if (bullet && entity) addFact(bullet[1], "canon", false);
  }

  return facts;
}

interface GroupedFacts {
  categories: Map<string, Map<string, Map<Visibility, Fact[]>>>;
}

function groupFacts(facts: Fact[]): GroupedFacts {
  const categories = new Map<string, Map<string, Map<Visibility, Fact[]>>>();

  for (const fact of facts) {
    const category = fact.category || "Characters";
    if (!categories.has(category)) categories.set(category, new Map());
    const entities = categories.get(category)!;
    if (!entities.has(fact.entity)) entities.set(fact.entity, new Map());
    const visibilities = entities.get(fact.entity)!;
    if (!visibilities.has(fact.visibility)) visibilities.set(fact.visibility, []);
    visibilities.get(fact.visibility)!.push(fact);
  }

  return { categories };
}

function orderedCategories(categories: string[]): string[] {
  const known = CATEGORY_ORDER.filter((category) => categories.includes(category));
  const unknown = categories.filter((category) => !CATEGORY_ORDER.includes(category)).sort();
  return [...known, ...unknown];
}

function bulletFor(fact: Fact, biblePath: string): string {
  const text = fact.attribute && fact.attribute !== "general"
    ? `**${fact.attribute}:** ${fact.value}`
    : fact.value;
  const links = formatSourceLinks(
    fact.sources.filter((source) => source.path && source.path !== biblePath),
  );
  return links ? `> - ${text} — ${links}` : `> - ${text}`;
}

export function renderStoryBible(
  facts: Fact[],
  options: { biblePath: string; sourcePath?: string; date?: string },
): string {
  const unique = new Map<string, Fact>();
  for (const fact of facts) {
    const key = factKey(fact);
    if (!unique.has(key)) unique.set(key, fact);
  }

  const { categories } = groupFacts([...unique.values()]);
  const out: string[] = ["# Story Bible", ""];

  if (options.sourcePath) {
    out.push(`> Seeded from [[${options.sourcePath}]]${options.date ? ` on ${options.date}` : ""}.`);
  } else {
    out.push(`> Canonical story reference. Edit freely.`);
  }
  out.push(
    `> Classify facts with [!canon], [!secret], [!planned], [!belief], [!lie] or [!intentional] callouts.`,
  );
  out.push("");

  for (const category of orderedCategories([...categories.keys()])) {
    out.push(`# ${category}`, "");
    const entities = categories.get(category)!;
    for (const [entity, visibilities] of entities) {
      out.push(`## ${entity}`, "");
      for (const visibility of VISIBILITIES) {
        const group = visibilities.get(visibility);
        if (!group || group.length === 0) continue;
        out.push(`> [!${visibility}]`);
        for (const fact of group) out.push(bulletFor(fact, options.biblePath));
        out.push("");
      }
    }
  }

  if (out.length <= 5) {
    out.push("> No facts yet. Run Add Reference Facts or scan a chapter.", "");
  }

  return `${out.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`;
}

function findHeading(
  lines: string[],
  expression: RegExp,
  from = 0,
  to = lines.length,
): number {
  for (let i = from; i < to; i++) {
    if (expression.test(lines[i])) return i;
  }
  return -1;
}

function sectionEnd(lines: string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    // Only a top-level heading ends a category. Entity headings (##) must not
    // make a new entity jump in front of the first existing one.
    if (/^#\s+/.test(lines[i])) return i;
  }
  return lines.length;
}

function entityEnd(lines: string[], start: number): number {
  for (let i = start + 1; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i]) || /^#\s+/.test(lines[i])) return i;
  }
  return lines.length;
}

function ensureTrailingBlank(lines: string[], index: number): void {
  if (index > 0 && lines[index - 1].trim() !== "") lines.splice(index, 0, "");
}

/**
 * Add bullets to an existing Story Bible while preserving unrelated content.
 * Existing facts are deduplicated by entity/attribute/value/visibility.
 */
export function mergeFactsIntoBible(
  content: string,
  facts: Fact[],
  biblePath: string,
): { content: string; inserted: number; skipped: number } {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const existing = new Set(parseStoryBible(content, biblePath).map(factKey));
  let inserted = 0;
  let skipped = 0;

  for (const fact of facts) {
    const key = factKey(fact);
    if (existing.has(key)) {
      skipped++;
      continue;
    }

    const category = fact.category || "Characters";
    const entity = fact.entity.trim();
    const visibility = fact.visibility;
    if (!entity) {
      skipped++;
      continue;
    }

    const entityRe = new RegExp(`^##\\s+${escapeRegExp(entity)}\\s*$`, "i");
    let entityIndex = findHeading(lines, entityRe);

    if (entityIndex === -1) {
      const categoryRe = new RegExp(`^#\\s+${escapeRegExp(category)}\\s*$`, "i");
      let categoryIndex = findHeading(lines, categoryRe);

      if (categoryIndex === -1) {
        ensureTrailingBlank(lines, lines.length);
        lines.push(`# ${category}`, "");
        categoryIndex = lines.length - 2;
      }

      const end = sectionEnd(lines, categoryIndex);
      ensureTrailingBlank(lines, end);
      lines.splice(
        end,
        0,
        `## ${entity}`,
        "",
        `> [!${visibility}]`,
        bulletFor(fact, biblePath),
        "",
      );
      entityIndex = end;
      existing.add(key);
      inserted++;
      continue;
    }

    const end = entityEnd(lines, entityIndex);
    const calloutRe = new RegExp(`^>\\s*\\[!${visibility}\\]`, "i");
    const calloutIndex = findHeading(lines, calloutRe, entityIndex + 1, end);

    if (calloutIndex === -1) {
      ensureTrailingBlank(lines, end);
      lines.splice(
        end,
        0,
        `> [!${visibility}]`,
        bulletFor(fact, biblePath),
        "",
      );
      existing.add(key);
      inserted++;
      continue;
    }

    let calloutEnd = calloutIndex + 1;
    while (calloutEnd < lines.length && lines[calloutEnd].startsWith(">")) calloutEnd++;
    let lastBullet = -1;
    for (let i = calloutIndex + 1; i < calloutEnd; i++) {
      if (/^>\s*[-*]\s+/.test(lines[i])) lastBullet = i;
    }
    const insertAt = lastBullet >= 0 ? lastBullet + 1 : calloutIndex + 1;
    lines.splice(insertAt, 0, bulletFor(fact, biblePath));
    existing.add(key);
    inserted++;
  }

  return {
    content: `${lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd()}\n`,
    inserted,
    skipped,
  };
}

export function getBibleSection(content: string, entity: string): string | null {
  const lines = content.replace(/\r\n/g, "\n").split("\n");
  const entityRe = new RegExp(`^##\\s+${escapeRegExp(entity)}\\s*$`, "i");
  const start = findHeading(lines, entityRe);
  if (start === -1) return null;
  const end = entityEnd(lines, start);
  return lines.slice(start, end).join("\n");
}

export function countBibleFacts(content: string, path: string): number {
  return parseStoryBible(content, path).length;
}

export function factFromRaw(
  raw: Record<string, unknown>,
  defaults: {
    category?: string;
    sourcePath: string;
    visibility?: Visibility;
    quote?: string;
    from?: number;
    to?: number;
    line?: number;
  },
): Fact | null {
  const entity = typeof raw.entity === "string" ? raw.entity.trim() : "";
  const attribute = typeof raw.attribute === "string" ? raw.attribute.trim() : "";
  const value = typeof raw.value === "string" ? raw.value.trim() : "";
  if (!entity || !value) return null;

  const visibility = asVisibility(
    typeof raw.visibility === "string" ? raw.visibility : defaults.visibility ?? "canon",
  ) ?? defaults.visibility ?? "canon";
  const category =
    typeof raw.category === "string" && CATEGORY_ORDER.includes(raw.category.trim())
      ? raw.category.trim()
      : defaults.category ?? "Characters";
  const quote = typeof raw.quote === "string" && raw.quote.trim()
    ? raw.quote.trim()
    : defaults.quote;
  const confidenceRaw = typeof raw.confidence === "number" ? raw.confidence : 0.8;

  return {
    id: `fact-${hashString(
      `${category}|${entity}|${attribute}|${value}|${visibility}|${defaults.sourcePath}|${quote ?? ""}`,
    )}`,
    category,
    entity,
    attribute: attribute || "general",
    value,
    visibility,
    kind: asKind(raw.kind),
    confidence: Math.max(0, Math.min(1, confidenceRaw)),
    sources: [
      {
        path: defaults.sourcePath,
        quote,
        from: defaults.from,
        to: defaults.to,
        line: defaults.line,
      },
    ],
  };
}
