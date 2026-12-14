export const ISSUE_TYPES = [
  "spelling",
  "grammar",
  "punctuation",
  "clarity",
  "conciseness",
  "style",
  "tone",
] as const;

export type IssueType = (typeof ISSUE_TYPES)[number];

/** A single suggestion, with document-absolute offsets. */
export interface GrammarIssue {
  id: string;
  from: number;
  to: number;
  original: string;
  suggestion: string;
  type: IssueType;
  explanation: string;
}

export type GrammarIgnoreScope = "occurrence" | "everywhere";

export type OwaPanelTab = "grammar" | "continuity" | "sources" | "review";

export interface GrammarSnapshot {
  path: string;
  issues: GrammarIssue[];
}

/** A saved grammar suggestion that should not be shown again. */
export interface IgnoredGrammarRule {
  id: string;
  scope: GrammarIgnoreScope;
  original: string;
  suggestion: string;
  type: IssueType;
  /** Set for occurrence rules. */
  notePath?: string;
  /** Last known document offsets, used to disambiguate nearby occurrences. */
  anchorFrom?: number;
  anchorTo?: number;
  /** Normalized context around an occurrence, for fuzzy matching. */
  context?: string;
  /** Short human-readable context for Settings. */
  excerpt?: string;
  createdAt: number;
}

export interface RawIssue {
  original: string;
  suggestion: string;
  type?: string;
  explanation?: string;
}

export interface ParseResult {
  issues: GrammarIssue[];
  skipped: number;
}
