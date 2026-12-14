import type { GrammarIssue, IgnoredGrammarRule } from "./types";

/** Threshold for treating a context snapshot as the same occurrence. */
export const GRAMMAR_CONTEXT_SIMILARITY = 0.8;

export function normalizeGrammarText(value: string): string {
  return value.replace(/\s+/g, " ").trim().toLowerCase();
}

export function grammarIssueKey(
  issue: Pick<GrammarIssue, "type" | "original" | "suggestion">,
): string {
  return [
    issue.type,
    normalizeGrammarText(issue.original),
    normalizeGrammarText(issue.suggestion),
  ].join("\u0000");
}

export function ignoredGrammarRuleKey(
  rule: Pick<IgnoredGrammarRule, "type" | "original" | "suggestion">,
): string {
  return grammarIssueKey(rule);
}

function oneLine(value: string): string {
  return value.replace(/\s+/g, " ").trim();
}

interface GrammarTokenChange {
  from: string;
  to: string;
}

function normalizedGrammarTokens(value: string): string[] {
  return (
    value
      .normalize("NFKC")
      .match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)?/gu) ?? []
  ).map((token) => token.toLowerCase());
}

/**
 * Reduce a correction to a single changed word/punctuation token pair.
 * "the Masters" -> "the Master" and "Yes, Masters." -> "Yes, Master." both
 * reduce to "masters" -> "master". Phrase-wide or multi-token changes return
 * null and fall back to exact phrase matching.
 */
function changedGrammarTokens(
  original: string,
  suggestion: string,
): GrammarTokenChange | null {
  const left = normalizedGrammarTokens(original);
  const right = normalizedGrammarTokens(suggestion);

  let prefix = 0;
  while (prefix < left.length && prefix < right.length && left[prefix] === right[prefix]) {
    prefix++;
  }

  let suffix = 0;
  while (
    suffix < left.length - prefix &&
    suffix < right.length - prefix &&
    left[left.length - 1 - suffix] === right[right.length - 1 - suffix]
  ) {
    suffix++;
  }

  const from = left.slice(prefix, left.length - suffix);
  const to = right.slice(prefix, right.length - suffix);
  if (from.length !== 1 || to.length !== 1 || from[0] === to[0]) return null;
  return { from: from[0], to: to[0] };
}

/** Case-insensitive match used by "Ignore everywhere" rules. */
export function grammarChangeMatches(
  rule: Pick<IgnoredGrammarRule, "original" | "suggestion">,
  issue: Pick<GrammarIssue, "original" | "suggestion">,
): boolean {
  if (
    normalizeGrammarText(rule.original) === normalizeGrammarText(issue.original) &&
    normalizeGrammarText(rule.suggestion) === normalizeGrammarText(issue.suggestion)
  ) {
    return true;
  }

  const ruleChange = changedGrammarTokens(rule.original, rule.suggestion);
  const issueChange = changedGrammarTokens(issue.original, issue.suggestion);
  return Boolean(
    ruleChange &&
      issueChange &&
      ruleChange.from === issueChange.from &&
      ruleChange.to === issueChange.to,
  );
}

/**
 * Capture a normalized sentence around an issue. The original text is part of
 * the context as well; the rule key covers it, while the surrounding sentence
 * distinguishes the same correction at different places in a note.
 */
export function grammarAnchor(
  text: string,
  from: number,
  to: number,
): { context: string; excerpt: string } {
  const start = Math.max(0, Math.min(from, text.length));
  const end = Math.max(start, Math.min(to, text.length));

  let sentenceStart = start;
  while (sentenceStart > 0) {
    const previous = text[sentenceStart - 1];
    if (previous === "\n" || previous === "." || previous === "!" || previous === "?") break;
    sentenceStart--;
  }

  let sentenceEnd = end;
  while (sentenceEnd < text.length) {
    const current = text[sentenceEnd];
    sentenceEnd++;
    if (current === "\n" || current === "." || current === "!" || current === "?") break;
  }

  // Keep unusually long run-on paragraphs from producing huge anchors.
  const contextStart = Math.max(sentenceStart, start - 120);
  const contextEnd = Math.min(sentenceEnd, end + 120);
  const contextText = text.slice(contextStart, contextEnd);
  const excerpt = oneLine(
    text.slice(Math.max(0, start - 45), Math.min(text.length, end + 45)),
  );

  return {
    context: normalizeGrammarText(contextText),
    excerpt: excerpt.length > 150 ? `${excerpt.slice(0, 149)}…` : excerpt,
  };
}

function bigramCounts(value: string): Map<string, number> {
  const counts = new Map<string, number>();
  for (let index = 0; index < value.length - 1; index++) {
    const bigram = value.slice(index, index + 2);
    counts.set(bigram, (counts.get(bigram) ?? 0) + 1);
  }
  return counts;
}

/**
 * Dice coefficient over character bigrams. This survives small edits such as
 * added words or punctuation while still distinguishing unrelated sentences.
 */
export function grammarContextSimilarity(left: string, right: string): number {
  if (left === right) return 1;
  if (!left || !right) return 0;

  const leftCounts = bigramCounts(left);
  const rightCounts = bigramCounts(right);
  let leftTotal = 0;
  let rightTotal = 0;
  let intersection = 0;

  for (const [bigram, count] of leftCounts) {
    leftTotal += count;
    intersection += Math.min(count, rightCounts.get(bigram) ?? 0);
  }
  for (const count of rightCounts.values()) rightTotal += count;

  if (leftTotal === 0 || rightTotal === 0) return 0;
  return (2 * intersection) / (leftTotal + rightTotal);
}

export interface GrammarIgnoreFilterResult {
  visible: GrammarIssue[];
  /** True when an occurrence rule's stored context was refreshed. */
  updated: boolean;
}

export function filterIgnoredGrammarIssues(
  issues: GrammarIssue[],
  rules: IgnoredGrammarRule[],
  notePath: string,
  text: string,
): GrammarIgnoreFilterResult {
  if (rules.length === 0) return { visible: [...issues], updated: false };

  const removed = new Set<string>();
  let updated = false;

  // Everywhere rules suppress every matching suggestion. They match the
  // corrected word/phrase, so "the Masters" -> "the Master" also covers
  // "Masters" -> "Master" and "Yes, Masters." -> "Yes, Master.".
  const everywhereRules = rules.filter((rule) => rule.scope === "everywhere");
  if (everywhereRules.length > 0) {
    for (const issue of issues) {
      if (everywhereRules.some((rule) => grammarChangeMatches(rule, issue))) {
        removed.add(issue.id);
      }
    }
  }

  // Occurrence rules claim the best remaining candidate, then refresh their
  // context and position so small edits keep matching.
  const occurrenceRules = rules.filter(
    (rule) => rule.scope === "occurrence" && rule.notePath === notePath,
  );
  for (const rule of occurrenceRules) {
    const ruleKey = ignoredGrammarRuleKey(rule);
    let best:
      | { issue: GrammarIssue; score: number; distance: number; anchor: ReturnType<typeof grammarAnchor> }
      | null = null;

    for (const issue of issues) {
      if (removed.has(issue.id)) continue;
      if (grammarIssueKey(issue) !== ruleKey) continue;

      const anchor = grammarAnchor(text, issue.from, issue.to);
      const score = grammarContextSimilarity(rule.context ?? "", anchor.context);
      if (score < GRAMMAR_CONTEXT_SIMILARITY) continue;

      const distance =
        rule.anchorFrom === undefined
          ? Number.MAX_SAFE_INTEGER
          : Math.abs(issue.from - rule.anchorFrom);
      if (
        !best ||
        score > best.score + 0.05 ||
        (Math.abs(score - best.score) <= 0.05 && distance < best.distance)
      ) {
        best = { issue, score, distance, anchor };
      }
    }

    if (!best) continue;
    removed.add(best.issue.id);

    if (rule.context !== best.anchor.context) {
      rule.context = best.anchor.context;
      updated = true;
    }
    if (rule.excerpt !== best.anchor.excerpt) {
      rule.excerpt = best.anchor.excerpt;
      updated = true;
    }
    if (rule.anchorFrom !== best.issue.from) {
      rule.anchorFrom = best.issue.from;
      updated = true;
    }
    if (rule.anchorTo !== best.issue.to) {
      rule.anchorTo = best.issue.to;
      updated = true;
    }
  }

  return {
    visible: issues.filter((issue) => !removed.has(issue.id)),
    updated,
  };
}

export function createGrammarRuleId(): string {
  return `gr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
}
