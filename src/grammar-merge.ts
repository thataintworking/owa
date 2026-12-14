import type { GrammarIssue } from "./types";

/**
 * Replace only issues that overlap the checked range. Issues outside the
 * range are preserved. A whole-note range (0..doc.length) therefore behaves
 * like a complete replacement.
 */
export function mergeGrammarIssues(
  existing: GrammarIssue[],
  incoming: GrammarIssue[],
  from: number,
  to: number,
): GrammarIssue[] {
  const outside = existing.filter((issue) => issue.to <= from || issue.from >= to);
  const merged = [...outside, ...incoming].sort(
    (left, right) =>
      left.from - right.from || left.to - right.to || left.id.localeCompare(right.id),
  );

  const result: GrammarIssue[] = [];
  let lastTo = -1;
  for (const issue of merged) {
    if (issue.from < lastTo) continue;
    result.push(issue);
    lastTo = issue.to;
  }
  return result;
}
