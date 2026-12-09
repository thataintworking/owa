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
