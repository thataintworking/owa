export type Visibility = "canon" | "secret" | "planned" | "belief" | "lie" | "intentional";
export type FactKind = "state" | "change" | "relationship" | "event" | "world-rule" | "other";
export type ProposalOrigin = "seed" | "chapter" | "current-note" | "reference";

export const VISIBILITIES: Visibility[] = [
  "canon",
  "secret",
  "planned",
  "belief",
  "lie",
  "intentional",
];

export const CATEGORY_ORDER = [
  "Characters",
  "Places",
  "Objects",
  "World Rules",
  "Timeline",
  "Terminology",
  "Notes",
];

export interface FactSource {
  path: string;
  quote?: string;
  from?: number;
  to?: number;
  line?: number;
}

export interface Fact {
  id: string;
  category: string;
  entity: string;
  attribute: string;
  value: string;
  visibility: Visibility;
  kind: FactKind;
  confidence: number;
  sources: FactSource[];
}

export interface Proposal {
  id: string;
  fact: Fact;
  origin: ProposalOrigin;
  baseBibleHash: string;
}

export interface Conflict {
  id: string;
  entity: string;
  attribute: string;
  values: string[];
  evidence: Fact[];
  verdict: string;
  confidence: number;
  explanation: string;
}

export interface FileCacheEntry {
  hash: string;
  facts: Fact[];
}

export interface ContinuityCache {
  version: number;
  bibleHash: string;
  bibleFacts: Fact[];
  files: Record<string, FileCacheEntry>;
  proposals: Proposal[];
  conflicts: Conflict[];
  ignored: string[];
  dismissed: string[];
}

export interface WorkState {
  working: boolean;
  stage: string;
  current: number;
  total: number;
  file?: string;
  message?: string;
}

export interface RawFact {
  category?: unknown;
  entity?: unknown;
  attribute?: unknown;
  value?: unknown;
  visibility?: unknown;
  kind?: unknown;
  quote?: unknown;
  confidence?: unknown;
  timeHint?: unknown;
}

export interface ConflictVerdict {
  verdict: string;
  confidence: number;
  explanation: string;
}

/** A selected fragment plus the nearby context used to resolve its subject. */
export interface SelectionCapture {
  selectedText: string;
  /** Masked nearby text; offsets still match the source document. */
  contextText: string;
  contextFrom: number;
  contextLine: number;
  sourcePath: string;
  from: number;
  to: number;
  line: number;
}

/** Editable fact data produced by selection extraction or the manual fallback. */
export interface ManualFactDraft {
  category: string;
  entity: string;
  attribute: string;
  value: string;
  visibility: Visibility;
  quote: string;
  sourcePath: string;
  from?: number;
  to?: number;
  line?: number;
}

export const EMPTY_CACHE: ContinuityCache = {
  version: 1,
  bibleHash: "",
  bibleFacts: [],
  files: {},
  proposals: [],
  conflicts: [],
  ignored: [],
  dismissed: [],
};
