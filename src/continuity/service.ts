import { normalizePath, TFile, type App } from "obsidian";
import { extractJson, maskIgnoredRegions, splitIntoChunks } from "../prompt";
import type { OwaSettings } from "../settings";
import { LlmClient } from "../llm";
import { isPathInStory, storyBiblePath, type StoryProfile } from "../stories";
import {
  factFromRaw,
  getBibleSection,
  mergeFactsIntoBible,
  parseStoryBible,
  renderStoryBible,
} from "./bible";
import { ContinuityCacheStore } from "./cache";
import {
  FACT_SCHEMA,
  VERDICT_SCHEMA,
  buildChapterMessages,
  buildSelectionMessages,
  buildSeedMessages,
  buildVerdictMessages,
} from "./prompts";
import {
  CATEGORY_ORDER,
  EMPTY_CACHE,
  type Conflict,
  type ContinuityCache,
  type Fact,
  type ManualFactDraft,
  type Proposal,
  type ProposalOrigin,
  type SelectionCapture,
  type Visibility,
  type WorkState,
} from "./types";
import {
  clamp,
  attributeKey,
  conflictKey,
  factKey,
  findQuoteForEntity,
  hashString,
  isSingleValuedAttribute,
  normalizeKey,
  normalizeValue,
} from "./util";

interface ContinuityServiceOptions {
  app: App;
  pluginDir: string;
  getSettings: () => OwaSettings;
  notify: (message: string, duration?: number) => void;
  confirmCloud: (action: string, detail: string) => Promise<boolean>;
  openPanel: () => void;
  isMultiStory: () => boolean;
}

const PROPOSAL_ID = (fact: Fact, origin: string, base: string) =>
  `p-${hashString(`${fact.id}|${origin}|${base}`)}`;

function lineNumberAt(text: string, offset: number): number {
  let line = 1;
  const end = Math.min(Math.max(offset, 0), text.length);
  for (let i = 0; i < end; i++) if (text[i] === "\n") line++;
  return line;
}

function sourceKey(source: Fact["sources"][number]): string {
  return [source.path, source.quote ?? "", source.from ?? "", source.to ?? ""].join("\u0000");
}

function dedupeFacts(facts: Fact[]): Fact[] {
  const unique = new Map<string, Fact>();
  for (const fact of facts) {
    const key = factKey(fact);
    const existing = unique.get(key);
    if (!existing) {
      unique.set(key, { ...fact, sources: [...fact.sources] });
      continue;
    }

    const knownSources = new Set(existing.sources.map(sourceKey));
    for (const source of fact.sources) {
      const sourceId = sourceKey(source);
      if (knownSources.has(sourceId)) continue;
      existing.sources.push(source);
      knownSources.add(sourceId);
    }
  }
  return [...unique.values()];
}

function categoryOf(value: unknown): string {
  const text = typeof value === "string" ? value.trim() : "";
  const allowed = ["Characters", "Places", "Objects", "World Rules", "Timeline", "Terminology", "Notes"];
  return allowed.includes(text) ? text : "Characters";
}

export class ContinuityService {
  private cacheStore: ContinuityCacheStore;
  private cache: ContinuityCache;
  private activeStory: StoryProfile | null = null;
  private multiStoryMode: boolean;
  private storyChangeQueue: Promise<void> = Promise.resolve();
  private storyRequest = 0;
  private switchingStory = false;
  private bibleContent = "";
  private work: WorkState = { working: false, stage: "idle", current: 0, total: 0 };
  private cancelRequested = false;
  private panelFocus: "review" | "continuity" | null = null;
  private listeners = new Set<() => void>();
  private initialized = false;

  constructor(private readonly options: ContinuityServiceOptions) {
    this.cacheStore = new ContinuityCacheStore(options.app, options.pluginDir, options.pluginDir);
    this.multiStoryMode = options.isMultiStory();
    this.cache = {
      version: 1,
      bibleHash: "",
      bibleFacts: [],
      files: {},
      proposals: [],
      conflicts: [],
      ignored: [],
      dismissed: [],
    };
  }

  private get settings(): OwaSettings {
    return this.options.getSettings();
  }

  private get app(): App {
    return this.options.app;
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.initialized = true;
    if (this.options.isMultiStory()) {
      this.cache = JSON.parse(JSON.stringify(EMPTY_CACHE)) as ContinuityCache;
      this.bibleContent = "";
      this.emit();
      return;
    }
    this.cache = await this.cacheStore.load();
    this.bibleContent = "";
    await this.refreshBibleFacts();
    this.emit();
  }

  getActiveStory(): StoryProfile | null {
    return this.activeStory;
  }

  setActiveStory(story: StoryProfile | null): Promise<void> {
    const request = ++this.storyRequest;
    const run = this.storyChangeQueue.then(async () => {
      if (request !== this.storyRequest) return;
      try {
        await this.applyActiveStory(story);
      } catch (error) {
        console.error("OWA: could not switch story", error);
      }
    });
    this.storyChangeQueue = run;
    return run;
  }

  private async applyActiveStory(story: StoryProfile | null): Promise<void> {
    if (this.work.working) return;
    const mode = this.options.isMultiStory();
    const modeChanged = mode !== this.multiStoryMode;
    this.multiStoryMode = mode;
    const sameStory =
      !modeChanged &&
      this.activeStory?.id === story?.id &&
      this.activeStory?.folder === story?.folder &&
      this.activeStory?.bibleFile === story?.bibleFile &&
      this.activeStory?.name === story?.name &&
      this.activeStory?.excludes === story?.excludes;
    if (sameStory) return;

    const desiredStory = mode ? story : null;
    let nextStore = this.cacheStore;
    let nextCache = this.cache;
    this.switchingStory = true;
    try {
      if (mode) {
        if (story) {
          nextStore = new ContinuityCacheStore(
            this.options.app,
            normalizePath(`${this.options.pluginDir}/stories/${story.id}`),
            normalizePath(`${story.folder}/.owa/backups`),
          );
          nextCache = await nextStore.load();
        } else {
          nextCache = JSON.parse(JSON.stringify(EMPTY_CACHE)) as ContinuityCache;
        }
      } else {
        nextStore = new ContinuityCacheStore(
          this.options.app,
          this.options.pluginDir,
          this.options.pluginDir,
        );
        nextCache = await nextStore.load();
      }
    } finally {
      this.switchingStory = false;
    }

    this.activeStory = desiredStory;
    this.cacheStore = nextStore;
    this.cache = nextCache;
    this.bibleContent = "";
    try {
      if (this.getStoryBiblePath()) await this.refreshBibleFacts();
    } finally {
      this.emit();
    }
  }

  private hasActiveStory(): boolean {
    if (this.switchingStory) return false;
    return !this.options.isMultiStory() || Boolean(this.activeStory);
  }

  private async requireActiveStory(): Promise<boolean> {
    if (this.switchingStory) {
      await this.notify("OWA: the active story is changing. Try again.");
      return false;
    }
    if (this.hasActiveStory()) return true;
    await this.notify("OWA: no active story. Open a note inside a story folder.");
    return false;
  }

  private isPathInActiveStory(path: string): boolean {
    if (!this.options.isMultiStory()) return true;
    return Boolean(this.activeStory && isPathInStory(path, this.activeStory));
  }

  getWork(): WorkState {
    return { ...this.work };
  }

  getProposals(): Proposal[] {
    return [...this.cache.proposals];
  }

  getConflicts(): Conflict[] {
    return [...this.cache.conflicts];
  }

  getBibleFacts(): Fact[] {
    return [...this.cache.bibleFacts];
  }

  getBibleFactCount(): number {
    return this.cache.bibleFacts.length;
  }

  getPendingCount(): number {
    return this.cache.proposals.length;
  }

  getCachedChapterSources(): Array<{ path: string; facts: number }> {
    return Object.entries(this.cache.files)
      .map(([path, entry]) => ({ path, facts: entry.facts.length }))
      .sort((left, right) => left.path.localeCompare(right.path));
  }

  getConflictCount(): number {
    return this.cache.conflicts.length;
  }

  refreshUI(): void {
    this.emit();
  }

  setPanelFocus(tab: "review" | "continuity"): void {
    this.panelFocus = tab;
  }

  consumePanelFocus(): "review" | "continuity" | null {
    const focus = this.panelFocus;
    this.panelFocus = null;
    return focus;
  }

  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  private emit(): void {
    for (const listener of this.listeners) {
      try {
        listener();
      } catch (error) {
        console.error("OWA listener error", error);
      }
    }
  }

  private setWork(patch: Partial<WorkState>): void {
    this.work = { ...this.work, ...patch };
    this.emit();
  }

  private begin(stage: string, total: number, file?: string): void {
    this.cancelRequested = false;
    this.work = { working: true, stage, current: 0, total: Math.max(1, total), file };
    this.emit();
  }

  private finishWork(): void {
    this.cancelRequested = false;
    this.work = { working: false, stage: "idle", current: 0, total: 0 };
    this.emit();
  }

  cancel(): void {
    if (!this.work.working) return;
    this.cancelRequested = true;
    this.setWork({ message: "Stopping after the current request…" });
  }

  private async save(): Promise<void> {
    if (this.switchingStory) return;
    if (this.options.isMultiStory() && !this.activeStory) return;
    await this.cacheStore.save(this.cache);
  }

  private async notify(message: string, duration?: number): Promise<void> {
    this.options.notify(message, duration);
  }

  private makeClient(textLength: number): LlmClient {
    const settings = this.settings;
    return new LlmClient(settings.host, settings.model, {
      provider: settings.provider,
      apiKey: settings.apiKey,
      temperature: settings.temperature,
      disableThinking: settings.disableThinking,
      numCtx: Math.max(4096, Math.ceil(textLength / 3) + 1536),
    });
  }

  private async confirmCloud(action: string, detail: string, client: LlmClient): Promise<boolean> {
    if (!(await client.isRemoteModel())) return true;
    return this.options.confirmCloud(action, detail);
  }

  getStoryBiblePath(): string {
    if (this.options.isMultiStory()) {
      return this.activeStory ? storyBiblePath(this.activeStory) : "";
    }
    const raw = this.settings.storyBiblePath.trim() || "Story Bible.md";
    return normalizePath(raw.toLowerCase().endsWith(".md") ? raw : `${raw}.md`);
  }

  getBibleFile(): TFile | null {
    const path = this.getStoryBiblePath();
    if (!path) return null;
    const file = this.app.vault.getAbstractFileByPath(path);
    return file instanceof TFile ? file : null;
  }

  getInductionFiles(): TFile[] {
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.isPathInActiveStory(file.path))
      .filter((file) => !this.isExcluded(file.path))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  async refreshBibleFacts(): Promise<boolean> {
    const file = this.getBibleFile();
    if (!file) {
      const changed = this.cache.bibleHash !== "" || this.cache.bibleFacts.length > 0;
      this.bibleContent = "";
      this.cache.bibleHash = "";
      this.cache.bibleFacts = [];
      if (changed && this.hasActiveStory()) await this.save();
      return changed;
    }

    const content = await this.app.vault.cachedRead(file);
    this.bibleContent = content;
    const hash = hashString(content);
    if (hash === this.cache.bibleHash) return false;

    this.cache.bibleHash = hash;
    this.cache.bibleFacts = parseStoryBible(content, this.getStoryBiblePath());
    await this.save();
    return true;
  }

  private isExcluded(path: string): boolean {
    if (path === this.getStoryBiblePath()) return true;
    if (path === ".obsidian" || path.startsWith(".obsidian/") || path.includes("/.obsidian/")) {
      return true;
    }
    if (path === ".owa" || path.startsWith(".owa/") || path.includes("/.owa/")) {
      return true;
    }

    const excludes = [
      this.settings.continuityExcludes,
      this.options.isMultiStory() ? this.activeStory?.excludes ?? "" : "",
    ].join("\n");
    const patterns = excludes
      .split(/[\n,]+/)
      .map((pattern) => pattern.trim().replace(/^\/+|\/+$/g, ""))
      .filter(Boolean);

    for (const pattern of patterns) {
      if (path === pattern || path.startsWith(`${pattern}/`) || path.includes(pattern)) return true;
    }
    return false;
  }

  private scanFiles(): TFile[] {
    return this.app.vault
      .getMarkdownFiles()
      .filter((file) => this.isPathInActiveStory(file.path))
      .filter((file) => !this.isExcluded(file.path))
      .sort((a, b) => a.path.localeCompare(b.path));
  }

  private estimatedChunks(file: TFile): number {
    return Math.max(1, Math.ceil(file.stat.size / Math.max(500, this.settings.maxChars)));
  }

  async addFactsFromFiles(files: TFile[]): Promise<void> {
    if (!this.settings.continuityEnabled) {
      await this.notify("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.work.working) {
      await this.notify("OWA: another operation is already running.");
      return;
    }
    if (!(await this.requireActiveStory())) return;

    const selected = [...new Map(
      files
        .filter((file) => file.extension === "md")
        .filter((file) => file.path !== this.getStoryBiblePath())
        .filter((file) => this.isPathInActiveStory(file.path))
        .filter((file) => !this.isExcluded(file.path))
        .map((file) => [file.path, file]),
    ).values()];
    if (selected.length === 0) {
      await this.notify("OWA: no eligible Markdown files were selected.");
      return;
    }

    await this.refreshBibleFacts();
    const maxSize = selected.reduce(
      (size, file) => Math.max(size, file.stat.size),
      this.settings.maxChars,
    );
    const client = this.makeClient(maxSize);
    const fileLabel = selected.length === 1 ? `The file "${selected[0].path}"` : `${selected.length} selected Markdown files`;
    if (!(await this.confirmCloud(
      "Add Reference Facts",
      `${fileLabel} and the current Story Bible will be sent to ${this.settings.model} at ${this.settings.host}.`,
      client,
    ))) return;

    this.begin("Adding facts from files", selected.length, selected[0].path);
    const facts: Fact[] = [];
    const errors: Array<{ path: string; message: string }> = [];

    try {
      for (let index = 0; index < selected.length; index++) {
        if (this.cancelRequested) break;

        const file = selected[index];
        this.setWork({
          current: index + 1,
          total: selected.length,
          file: file.path,
          stage: "Adding facts from files",
          message: undefined,
        });

        try {
          const content = await this.app.vault.cachedRead(file);
          const text = maskIgnoredRegions(content);
          const chunks = splitIntoChunks(text, this.settings.maxChars);
          if (chunks.length === 0) continue;

          const fileFacts = await this.extractChunks({
            source: file,
            originalText: content,
            maskedText: text,
            chunks,
            mode: "seed",
            onChunk: (chunkIndex, total) => {
              this.setWork({
                current: index + 1,
                total: selected.length,
                file: file.path,
                stage: "Adding facts from files",
                message: total > 1 ? `${chunkIndex + 1}/${total}` : undefined,
              });
            },
          });
          facts.push(...fileFacts);
        } catch (error) {
          errors.push({
            path: file.path,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      }

      const cancelled = this.cancelRequested;
      const unique = dedupeFacts(facts);
      const before = this.cache.proposals.length;
      await this.addProposals("reference", unique);
      const added = this.cache.proposals.length - before;

      if (added > 0) this.setPanelFocus("review");
      await this.save();

      if (cancelled) {
        await this.notify(
          `OWA: stopped. ${added} new fact${added === 1 ? "" : "s"} ready for review.`,
        );
      } else if (added > 0) {
        await this.notify(
          `OWA: ${added} new fact${added === 1 ? "" : "s"} ready for review.`,
        );
      } else {
        await this.notify("OWA: no new facts were found; they may already be in the Story Bible or dismissed.");
      }

      if (errors.length > 0) {
        console.error("OWA file induction errors", errors);
        await this.notify(
          `OWA: ${errors.length} file${errors.length === 1 ? "" : "s"} could not be processed. See the developer console for details.`,
          10000,
        );
      }

      if (this.settings.autoOpenPanel && added > 0) this.options.openPanel();
    } catch (error) {
      await this.notify(`OWA: ${error instanceof Error ? error.message : String(error)}`, 10000);
    } finally {
      this.finishWork();
    }
  }

  async extractCurrentNote(): Promise<void> {
    if (!this.settings.continuityEnabled) {
      await this.notify("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.work.working) {
      await this.notify("OWA: another operation is already running.");
      return;
    }
    if (!(await this.requireActiveStory())) return;

    const active = this.app.workspace.getActiveFile();
    if (!active || active.extension !== "md") {
      await this.notify("OWA: open a Markdown note first.");
      return;
    }
    if (!this.isPathInActiveStory(active.path)) {
      await this.notify("OWA: this note is outside the active story folder.");
      return;
    }
    if (active.path === this.getStoryBiblePath()) {
      await this.notify("OWA: this is the Story Bible. Edit it directly, or use Check continuity.");
      return;
    }

    await this.refreshBibleFacts();
    const content = await this.app.vault.cachedRead(active);
    const text = maskIgnoredRegions(content);
    const chunks = splitIntoChunks(text, this.settings.maxChars);
    if (chunks.length === 0) {
      await this.notify("OWA: this note is empty.");
      return;
    }

    const client = this.makeClient(active.stat.size);
    if (!(await this.confirmCloud(
      "Extract facts from the current note",
      `The note "${active.path}" and the Story Bible will be sent to ${this.settings.model} at ${this.settings.host}.`,
      client,
    ))) return;

    this.begin("Extracting facts", chunks.length, active.path);
    try {
      const facts = await this.extractChunks({
        source: active,
        originalText: content,
        maskedText: text,
        chunks,
        mode: "chapter",
        onChunk: (index, total) => {
          this.setWork({ current: index + 1, total, file: active.path, stage: "Extracting facts" });
        },
      });

      if (this.cancelRequested) {
        await this.notify("OWA: extraction cancelled.");
        return;
      }

      this.cache.files[active.path] = { hash: hashString(content), facts };
      const before = this.cache.proposals.length;
      await this.addProposals("current-note", facts);
      const added = this.cache.proposals.length - before;
      if (added > 0) this.setPanelFocus("review");
      await this.save();
      if (this.settings.autoOpenPanel && added > 0) this.options.openPanel();
      await this.notify(
        facts.length > 0
          ? `OWA: extracted ${facts.length} fact${facts.length === 1 ? "" : "s"}. Review the proposed additions.`
          : "OWA: no continuity-critical facts found.",
      );
    } catch (error) {
      await this.notify(`OWA: ${error instanceof Error ? error.message : String(error)}`, 10000);
    } finally {
      this.finishWork();
    }
  }

  async scanVault(): Promise<void> {
    if (!this.settings.continuityEnabled) {
      await this.notify("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.work.working) {
      await this.notify("OWA: another operation is already running.");
      return;
    }
    if (!(await this.requireActiveStory())) return;

    const files = this.scanFiles();
    if (files.length === 0) {
      await this.notify("OWA: no Markdown files to scan after exclusions.");
      return;
    }

    const included = new Set(files.map((file) => file.path));
    for (const path of Object.keys(this.cache.files)) {
      if (!included.has(path)) delete this.cache.files[path];
    }

    await this.refreshBibleFacts();
    const client = this.makeClient(this.settings.maxChars);
    if (!(await this.confirmCloud(
      "Scan story files for facts",
      `${files.length} Markdown files and the Story Bible will be sent to ${this.settings.model} at ${this.settings.host}.`,
      client,
    ))) return;

    const total = files.reduce((sum, file) => sum + this.estimatedChunks(file), 0);
    const before = this.cache.proposals.length;
    this.begin("Scanning story files", total);
    let processed = 0;
    let extractedFiles = 0;
    const errors: string[] = [];

    try {
      for (const file of files) {
        if (this.cancelRequested) break;
        this.setWork({
          stage: "Scanning story files",
          current: processed,
          total,
          file: file.path,
          message: `${extractedFiles}/${files.length} files`,
        });

        let content: string;
        try {
          content = await this.app.vault.cachedRead(file);
        } catch (error) {
          errors.push(`${file.path}: ${String(error)}`);
          processed += this.estimatedChunks(file);
          continue;
        }

        const hash = hashString(content);
        const cached = this.cache.files[file.path];
        if (cached && cached.hash === hash) {
          await this.addProposals("chapter", cached.facts);
          processed += this.estimatedChunks(file);
          extractedFiles++;
          continue;
        }

        const text = maskIgnoredRegions(content);
        const chunks = splitIntoChunks(text, this.settings.maxChars);
        if (chunks.length === 0) {
          processed += this.estimatedChunks(file);
          continue;
        }

        try {
          const facts = await this.extractChunks({
            source: file,
            originalText: content,
            maskedText: text,
            chunks,
            mode: "chapter",
            onChunk: (index, _chunkTotal) => {
              this.setWork({
                stage: "Scanning story files",
                current: processed + index + 1,
                total,
                file: file.path,
                message: `${extractedFiles + 1}/${files.length} files`,
              });
            },
          });

          if (this.cancelRequested) break;
          this.cache.files[file.path] = { hash, facts };
          await this.addProposals("chapter", facts);
          extractedFiles++;
        } catch (error) {
          errors.push(`${file.path}: ${error instanceof Error ? error.message : String(error)}`);
        }

        processed += chunks.length;
        await this.save();
      }

      await this.refreshBibleFacts();
      await this.save();
      const added = this.cache.proposals.length - before;
      if (added > 0) this.setPanelFocus("review");
      if (this.settings.autoOpenPanel && added > 0) this.options.openPanel();

      if (this.cancelRequested) {
        await this.notify(
          `OWA: scan cancelled. ${this.cache.proposals.length} fact${this.cache.proposals.length === 1 ? "" : "s"} are waiting for review.`,
        );
      } else {
        await this.notify(
          `OWA: scanned ${extractedFiles}/${files.length} story files. ${this.cache.proposals.length} fact${this.cache.proposals.length === 1 ? "" : "s"} waiting for review.`,
        );
      }
      if (errors.length > 0) {
        console.error("OWA scan errors", errors);
        await this.notify(`OWA: ${errors.length} story file${errors.length === 1 ? "" : "s"} could not be scanned. See the developer console for details.`, 10000);
      }
    } finally {
      this.finishWork();
    }
  }

  private async extractChunks(input: {
    source: TFile;
    originalText: string;
    maskedText: string;
    chunks: Array<{ start: number; end: number }>;
    mode: "seed" | "chapter";
    onChunk?: (index: number, total: number) => void;
  }): Promise<Fact[]> {
    const { source, originalText, maskedText, chunks, mode, onChunk } = input;
    const knownEntities = [...new Set(this.cache.bibleFacts.map((fact) => fact.entity).filter(Boolean))];
    const bibleAttributes = [
      ...new Set(this.cache.bibleFacts.map((fact) => fact.attribute).filter((a) => a && a !== "general")),
    ];
    const maxLength = chunks.reduce((size, chunk) => Math.max(size, chunk.end - chunk.start), 0);
    const client = this.makeClient(maxLength);
    const facts: Fact[] = [];

    for (let index = 0; index < chunks.length; index++) {
      if (this.cancelRequested) break;
      onChunk?.(index, chunks.length);

      const chunk = chunks[index];
      const chunkText = maskedText.slice(chunk.start, chunk.end);
      if (!chunkText.trim()) continue;

      const messages = mode === "seed"
        ? buildSeedMessages(chunkText, source.path, knownEntities)
        : buildChapterMessages(chunkText, source.path, knownEntities, bibleAttributes);

      const response = await client.chat(messages, FACT_SCHEMA);
      const parsed = extractJson(response) as { facts?: unknown };
      const rawFacts = Array.isArray(parsed?.facts) ? parsed.facts : [];

      for (const entry of rawFacts) {
        if (!entry || typeof entry !== "object") continue;
        const raw = entry as Record<string, unknown>;
        const entityHint = typeof raw.entity === "string" ? raw.entity : "";
        const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
        const value = typeof raw.value === "string" ? raw.value.trim() : "";
        // Models sometimes paraphrase the quote. Prefer the exact quote, but
        // fall back to the normalized value if it can be located in the text.
        let range = quote ? findQuoteForEntity(chunkText, quote, entityHint) : null;
        if (!range && value) range = findQuoteForEntity(chunkText, value, entityHint);
        const from = range ? chunk.start + range.from : chunk.start;
        const to = range ? chunk.start + range.to : chunk.end;
        const exactQuote = range ? originalText.slice(from, to) : quote || value;
        const fact = factFromRaw(raw, {
          category: categoryOf(raw.category),
          sourcePath: source.path,
          visibility: "canon",
          quote: exactQuote,
          from,
          to,
          line: lineNumberAt(originalText, from),
        });
        if (fact) facts.push(fact);
      }
    }

    return dedupeFacts(facts);
  }

  private async addProposals(origin: ProposalOrigin, facts: Fact[]): Promise<void> {
    await this.refreshBibleFacts();
    const bibleKeys = new Set(this.cache.bibleFacts.map(factKey));
    const dismissed = new Set(this.cache.dismissed);
    const proposalKeys = new Set(this.cache.proposals.map((proposal) => factKey(proposal.fact)));

    // Track canon values already represented in this batch and in the pending queue.
    const knownValues = new Map<string, Set<string>>();
    const addKnown = (fact: Fact) => {
      if (fact.visibility !== "canon" || fact.kind === "change") return;
      const key = `${normalizeKey(fact.entity)}|${attributeKey(fact.attribute)}`;
      if (!knownValues.has(key)) knownValues.set(key, new Set());
      knownValues.get(key)!.add(normalizeValue(fact.value));
    };
    for (const fact of this.cache.bibleFacts) addKnown(fact);
    for (const proposal of this.cache.proposals) addKnown(proposal.fact);

    for (const fact of facts) {
      const key = factKey(fact);
      if (bibleKeys.has(key) || proposalKeys.has(key) || dismissed.has(key)) continue;

      const groupKey = `${normalizeKey(fact.entity)}|${attributeKey(fact.attribute)}`;
      // A planned note that merely repeats an established canon value adds no
      // information; skip the duplicate. A planned value that differs is useful.
      if (fact.visibility === "planned") {
        const values = knownValues.get(groupKey);
        if (values && values.has(normalizeValue(fact.value))) continue;
      }

      // A single-valued canon fact that disagrees with an established canon
      // value is a continuity conflict, not a Bible addition. Let the Conflicts
      // tab catch it. Multi-valued attributes (Possessions, Relationships,
      // Skills, Backstory...) can legitimately have several facts.
      if (
        origin !== "seed" &&
        origin !== "reference" &&
        fact.visibility === "canon" &&
        fact.kind !== "change" &&
        isSingleValuedAttribute(fact.attribute)
      ) {
        const values = knownValues.get(groupKey);
        if (values && values.size > 0 && !values.has(normalizeValue(fact.value))) {
          continue;
        }
      }

      this.cache.proposals.push({
        id: PROPOSAL_ID(fact, origin, this.cache.bibleHash),
        fact,
        origin,
        baseBibleHash: this.cache.bibleHash,
      });
      proposalKeys.add(key);
      addKnown(fact);
    }
  }

  async acceptProposals(ids: string[]): Promise<void> {
    const selected = this.cache.proposals.filter((proposal) => ids.includes(proposal.id));
    if (selected.length === 0) {
      await this.notify("OWA: no facts selected.");
      return;
    }

    await this.refreshBibleFacts();
    for (const proposal of selected) {
      if (proposal.baseBibleHash !== this.cache.bibleHash) {
        await this.notify(
          "OWA: the Story Bible changed after these facts were prepared. Run Add Reference Facts or scan again so the review is based on the current file.",
          10000,
        );
        return;
      }
    }

    const existing = this.getBibleFile();
    const current = existing ? await this.app.vault.cachedRead(existing) : "";
    const facts = dedupeFacts(selected.map((proposal) => proposal.fact));

    let nextContent: string;
    let inserted: number;
    let skipped: number;
    if (existing) {
      const result = mergeFactsIntoBible(current, facts, this.getStoryBiblePath());
      nextContent = result.content;
      inserted = result.inserted;
      skipped = result.skipped;
    } else {
      nextContent = renderStoryBible(facts, {
        biblePath: this.getStoryBiblePath(),
        date: new Date().toISOString().slice(0, 10),
      });
      inserted = facts.length;
      skipped = 0;
    }

    if (existing) await this.cacheStore.backupStoryBible(current);
    await this.writeBible(nextContent);
    this.cache.proposals = this.cache.proposals.filter((proposal) => !ids.includes(proposal.id));
    this.cache.bibleHash = hashString(nextContent);
    this.cache.bibleFacts = parseStoryBible(nextContent, this.getStoryBiblePath());
    this.bibleContent = nextContent;
    // Remaining proposals were prepared against the previous Bible. Our write
    // only added facts, so they can safely be applied to the new revision.
    this.cache.proposals = this.cache.proposals.map((proposal) => ({
      ...proposal,
      baseBibleHash: this.cache.bibleHash,
    }));
    await this.save();
    await this.notify(
      `OWA: ${inserted} fact${inserted === 1 ? "" : "s"} added to the Story Bible${skipped > 0 ? `; ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped` : ""}.`,
    );
    this.emit();
  }

  async extractSelectionFacts(capture: SelectionCapture): Promise<ManualFactDraft[] | null> {
    await this.refreshBibleFacts();

    const knownEntities = [
      ...new Set(this.cache.bibleFacts.map((fact) => fact.entity).filter(Boolean)),
    ];
    const bibleAttributes = [
      ...new Set(
        this.cache.bibleFacts
          .map((fact) => fact.attribute)
          .filter((attribute) => attribute && attribute !== "general"),
      ),
    ];

    const client = this.makeClient(capture.contextText.length + capture.selectedText.length);
    const detail = `The selected text “${capture.selectedText.slice(0, 120)}” and nearby context will be sent to ${this.settings.model} at ${this.settings.host}.`;
    if (!(await this.confirmCloud("Add selection to Story Bible", detail, client))) return null;

    const response = await client.chat(
      buildSelectionMessages(
        capture.selectedText,
        capture.contextText,
        capture.sourcePath,
        knownEntities,
        bibleAttributes,
      ),
      FACT_SCHEMA,
    );

    const parsed = extractJson(response) as { facts?: unknown };
    const rawFacts = Array.isArray(parsed?.facts) ? parsed.facts : [];
    const facts: Fact[] = [];

    for (const entry of rawFacts) {
      if (!entry || typeof entry !== "object") continue;
      const raw = entry as Record<string, unknown>;
      const entityHint = typeof raw.entity === "string" ? raw.entity : "";
      const quote = typeof raw.quote === "string" ? raw.quote.trim() : "";
      const value = typeof raw.value === "string" ? raw.value.trim() : "";
      let range = quote ? findQuoteForEntity(capture.contextText, quote, entityHint) : null;
      if (!range && value) range = findQuoteForEntity(capture.contextText, value, entityHint);

      const from = range ? capture.contextFrom + range.from : capture.from;
      const to = range ? capture.contextFrom + range.to : capture.to;
      const exactQuote = range
        ? capture.contextText.slice(range.from, range.to)
        : capture.selectedText || quote || value;
      const line = range
        ? capture.contextLine + lineNumberAt(capture.contextText, range.from) - 1
        : capture.line;
      const fact = factFromRaw(raw, {
        category: categoryOf(raw.category),
        sourcePath: capture.sourcePath,
        visibility: "canon",
        quote: exactQuote,
        from,
        to,
        line,
      });
      if (fact) facts.push(fact);
    }

    return dedupeFacts(facts).map((fact) => {
      const source = fact.sources[0];
      return {
        category: fact.category,
        entity: fact.entity,
        attribute: fact.attribute === "general" ? "Note" : fact.attribute,
        value: fact.value,
        visibility: fact.visibility,
        quote: source?.quote || capture.selectedText,
        sourcePath: capture.sourcePath,
        from: source?.from,
        to: source?.to,
        line: source?.line,
      };
    });
  }

  async addManualFacts(
    drafts: ManualFactDraft[],
  ): Promise<{ inserted: number; skipped: number }> {
    if (!(await this.requireActiveStory())) return { inserted: 0, skipped: 0 };
    if (
      this.options.isMultiStory() &&
      drafts.some((draft) => !this.isPathInActiveStory(draft.sourcePath))
    ) {
      await this.notify("OWA: these facts are outside the active story folder.");
      return { inserted: 0, skipped: 0 };
    }

    const facts: Fact[] = [];

    for (const draft of drafts) {
      const entity = draft.entity.trim();
      const value = draft.value.replace(/\s+/g, " ").trim();
      if (!entity || !value) continue;

      const category = CATEGORY_ORDER.includes(draft.category) ? draft.category : "Notes";
      const attribute = draft.attribute.trim() || "Note";
      const quote = draft.quote.trim() || value;
      facts.push({
        id: `fact-${hashString(
          `${category}|${entity}|${attribute}|${value}|${draft.visibility}|${draft.sourcePath}|${quote}`,
        )}`,
        category,
        entity,
        attribute,
        value,
        visibility: draft.visibility,
        kind: "state",
        confidence: 1,
        sources: [
          {
            path: draft.sourcePath,
            quote,
            from: draft.from,
            to: draft.to,
            line: draft.line,
          },
        ],
      });
    }

    const unique = dedupeFacts(facts);
    if (unique.length === 0) return { inserted: 0, skipped: 0 };

    const existing = this.getBibleFile();
    const current = existing ? await this.app.vault.cachedRead(existing) : "";
    let nextContent: string;
    let inserted: number;
    let skipped: number;

    if (existing) {
      const result = mergeFactsIntoBible(current, unique, this.getStoryBiblePath());
      nextContent = result.content;
      inserted = result.inserted;
      skipped = result.skipped;
    } else {
      nextContent = renderStoryBible(unique, {
        biblePath: this.getStoryBiblePath(),
        date: new Date().toISOString().slice(0, 10),
      });
      inserted = unique.length;
      skipped = 0;
    }

    if (inserted > 0) {
      if (existing) await this.cacheStore.backupStoryBible(current);
      await this.writeBible(nextContent);
      this.cache.bibleHash = hashString(nextContent);
      this.cache.bibleFacts = parseStoryBible(nextContent, this.getStoryBiblePath());
      this.bibleContent = nextContent;

      const insertedKeys = new Set(unique.map(factKey));
      this.cache.proposals = this.cache.proposals
        .filter((proposal) => !insertedKeys.has(factKey(proposal.fact)))
        .map((proposal) => ({ ...proposal, baseBibleHash: this.cache.bibleHash }));
      this.cache.dismissed = this.cache.dismissed.filter((key) => !insertedKeys.has(key));
      await this.save();
      this.emit();
    }

    await this.notify(
      inserted > 0
        ? `OWA: ${inserted} fact${inserted === 1 ? "" : "s"} added to the Story Bible${skipped > 0 ? `; ${skipped} duplicate${skipped === 1 ? "" : "s"} skipped` : ""}.`
        : "OWA: that fact is already in the Story Bible.",
    );

    return { inserted, skipped };
  }

  async setProposalVisibility(id: string, visibility: Visibility): Promise<void> {
    const proposal = this.cache.proposals.find((item) => item.id === id);
    if (!proposal || proposal.fact.visibility === visibility) return;
    proposal.fact.visibility = visibility;
    await this.save();
    this.emit();
  }

  async dismissProposals(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    const dismissedKeys = new Set(this.cache.dismissed);
    for (const proposal of this.cache.proposals) {
      if (ids.includes(proposal.id)) dismissedKeys.add(factKey(proposal.fact));
    }
    this.cache.dismissed = [...dismissedKeys];
    this.cache.proposals = this.cache.proposals.filter((proposal) => !ids.includes(proposal.id));
    await this.save();
    this.emit();
  }

  async resetDismissed(): Promise<void> {
    if (!(await this.requireActiveStory())) return;
    this.cache.dismissed = [];
    await this.save();
    this.emit();
  }

  async resetIgnoredConflicts(): Promise<void> {
    if (!(await this.requireActiveStory())) return;
    this.cache.ignored = [];
    await this.save();
    this.emit();
  }

  async ignoreConflict(id: string): Promise<void> {
    if (!this.cache.ignored.includes(id)) this.cache.ignored.push(id);
    this.cache.conflicts = this.cache.conflicts.filter((conflict) => conflict.id !== id);
    await this.save();
    this.emit();
  }

  /**
   * Verify that an edited passage really resolves a conflict. Only chapter
   * sources whose content changed are re-extracted, then the adjudication is
   * repeated for this entity/attribute. No Review proposals are added.
   */
  async recheckConflict(id: string): Promise<void> {
    if (!this.settings.continuityEnabled) {
      await this.notify("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.work.working) {
      await this.notify("OWA: another operation is already running.");
      return;
    }

    const conflict = this.cache.conflicts.find((item) => item.id === id);
    if (!conflict) return;

    await this.refreshBibleFacts();
    const group = this.findFactGroup(conflict.entity, conflict.attribute);
    const paths = [
      ...new Set(
        group
          .filter((fact) => !fact.id.startsWith("bible-"))
          .flatMap((fact) => fact.sources.map((source) => source.path))
          .filter(Boolean),
      ),
    ].filter((path) => path !== this.getStoryBiblePath());

    const changed: Array<{
      file: TFile;
      content: string;
      masked: string;
      chunks: Array<{ start: number; end: number }>;
    }> = [];

    for (const path of paths) {
      const file = this.app.vault.getAbstractFileByPath(path);
      if (!(file instanceof TFile) || file.extension !== "md") continue;
      const content = await this.app.vault.cachedRead(file);
      if (this.cache.files[file.path]?.hash === hashString(content)) continue;
      const masked = maskIgnoredRegions(content);
      const chunks = splitIntoChunks(masked, this.settings.maxChars);
      if (chunks.length === 0) continue;
      changed.push({ file, content, masked, chunks });
    }

    const client = this.makeClient(this.settings.maxChars);
    const detail = changed.length
      ? `OWA will re-extract ${changed.length} changed chapter${changed.length === 1 ? "" : "s"} and ask ${this.settings.model} at ${this.settings.host} to compare the evidence again.`
      : `OWA will ask ${this.settings.model} at ${this.settings.host} to compare the existing evidence again.`;
    if (!(await this.confirmCloud("Re-check a continuity issue", detail, client))) return;

    const total = changed.reduce((sum, item) => sum + item.chunks.length, 0) + 1;
    this.begin("Re-checking issue", total, conflict.entity);
    const errors: string[] = [];

    try {
      let processed = 0;
      for (const item of changed) {
        if (this.cancelRequested) break;
        try {
          const facts = await this.extractChunks({
            source: item.file,
            originalText: item.content,
            maskedText: item.masked,
            chunks: item.chunks,
            mode: "chapter",
            onChunk: (index, _chunkTotal) => {
              this.setWork({
                stage: "Re-checking issue",
                current: processed + index + 1,
                total,
                file: item.file.path,
                message: `${conflict.entity} — ${conflict.attribute}`,
              });
            },
          });
          if (this.cancelRequested) break;
          this.cache.files[item.file.path] = { hash: hashString(item.content), facts };
        } catch (error) {
          errors.push(
            `${item.file.path}: ${error instanceof Error ? error.message : String(error)}`,
          );
        }
        processed += item.chunks.length;
        await this.save();
      }

      if (this.cancelRequested) {
        await this.notify("OWA: re-check cancelled. The conflict was left in place.");
        return;
      }

      await this.refreshBibleFacts();
      await this.save();

      const updatedGroup = this.findFactGroup(conflict.entity, conflict.attribute);
      const hasChapter = updatedGroup.some((fact) => !fact.id.startsWith("bible-"));
      const canonValues = [
        ...new Set(
          updatedGroup
            .filter((fact) => fact.visibility === "canon")
            .map((fact) => fact.value.trim()),
        ),
      ];
      const stillCandidate =
        hasChapter && isSingleValuedAttribute(conflict.attribute) && canonValues.length >= 2;

      let updated: Conflict | null = null;
      if (stillCandidate) {
        this.setWork({
          stage: "Re-checking issue",
          current: total,
          total,
          file: conflict.entity,
          message: `${conflict.entity} — ${conflict.attribute}`,
        });
        const section = getBibleSection(this.bibleContent, conflict.entity);
        const messages = buildVerdictMessages(
          conflict.entity,
          conflict.attribute,
          this.selectEvidence(updatedGroup),
          section,
        );
        const promptLength = messages.reduce((sum, message) => sum + message.content.length, 0);
        const verdictClient = this.makeClient(promptLength);
        const response = await verdictClient.chat(messages, VERDICT_SCHEMA);
        const parsed = extractJson(response) as {
          verdict?: unknown;
          confidence?: unknown;
          explanation?: unknown;
        };
        const verdict =
          typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase() : "insufficient";
        const confidence = clamp(
          typeof parsed.confidence === "number" ? parsed.confidence : 0,
          0,
          1,
        );
        if (verdict === "contradiction" && confidence >= this.settings.conflictConfidence) {
          const newId = `c-${hashString(conflictKey(conflict.entity, conflict.attribute, canonValues))}`;
          if (!this.cache.ignored.includes(newId)) {
            updated = {
              id: newId,
              entity: conflict.entity,
              attribute: conflict.attribute,
              values: canonValues,
              evidence: this.selectEvidence(updatedGroup, 10),
              verdict,
              confidence,
              explanation:
                typeof parsed.explanation === "string" && parsed.explanation.trim()
                  ? parsed.explanation.trim()
                  : "The model found an unexplained contradiction.",
            };
          }
        }
      }

      this.cache.conflicts = this.cache.conflicts.filter((item) => item.id !== id);
      if (updated && !this.cache.conflicts.some((item) => item.id === updated.id)) {
        this.cache.conflicts.push(updated);
      }
      await this.save();
      this.setPanelFocus("continuity");
      this.emit();

      if (updated) {
        await this.notify(
          "OWA: the issue is still present after the re-check. The evidence has been refreshed.",
        );
      } else {
        await this.notify("OWA: issue re-checked and resolved.");
      }
      if (errors.length > 0) {
        console.error("OWA conflict re-check errors", errors);
        await this.notify(
          `OWA: ${errors.length} chapter${errors.length === 1 ? "" : "s"} could not be re-extracted. See the developer console for details.`,
          10000,
        );
      }
    } catch (error) {
      await this.notify(
        `OWA: re-check failed: ${error instanceof Error ? error.message : String(error)}`,
        10000,
      );
    } finally {
      this.finishWork();
    }
  }

  private findFactGroup(entity: string, attribute: string): Fact[] {
    const key = `${normalizeKey(entity)}|${attributeKey(attribute)}`;
    return [...this.cache.bibleFacts, ...Object.values(this.cache.files).flatMap((entry) => entry.facts)].filter(
      (fact) => `${normalizeKey(fact.entity)}|${attributeKey(fact.attribute)}` === key,
    );
  }

  async previewProposals(ids: string[]): Promise<string> {
    const selected = this.cache.proposals.filter((proposal) => ids.includes(proposal.id));
    const facts = dedupeFacts(selected.map((proposal) => proposal.fact));
    const existing = this.getBibleFile();
    if (!existing) {
      return renderStoryBible(facts, {
        biblePath: this.getStoryBiblePath(),
        date: new Date().toISOString().slice(0, 10),
      });
    }
    const current = await this.app.vault.cachedRead(existing);
    return mergeFactsIntoBible(current, facts, this.getStoryBiblePath()).content;
  }

  private async writeBible(content: string): Promise<void> {
    const path = this.getStoryBiblePath();
    const existing = this.getBibleFile();
    if (existing) {
      await this.app.vault.modify(existing, content);
      return;
    }

    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    if (folder) {
      const folderFile = this.app.vault.getAbstractFileByPath(folder);
      if (!folderFile) await this.app.vault.createFolder(folder);
    }
    await this.app.vault.create(path, content);
  }

  async checkContinuity(): Promise<void> {
    if (!this.settings.continuityEnabled) {
      await this.notify("OWA: continuity features are disabled in settings.");
      return;
    }
    if (this.work.working) {
      await this.notify("OWA: another operation is already running.");
      return;
    }
    if (!(await this.requireActiveStory())) return;

    await this.refreshBibleFacts();
    if (!this.getBibleFile() || this.cache.bibleFacts.length === 0) {
      await this.notify("OWA: Story Bible is missing or empty.");
      return;
    }

    const allFacts = [
      ...this.cache.bibleFacts,
      ...Object.values(this.cache.files).flatMap((entry) => entry.facts),
    ];

    const groups = new Map<string, Fact[]>();
    for (const fact of allFacts) {
      if (!fact.attribute || fact.attribute === "general") continue;
      const key = `${normalizeKey(fact.entity)}|${attributeKey(fact.attribute)}`;
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key)!.push(fact);
    }

    const candidates = [...groups.values()].filter((group) => {
      // The Story Bible is authoritative. Do not flag differences among its own
      // broad attribute bullets (e.g. several "Family background" facts). Only
      // compare once at least one chapter fact participates.
      const hasChapter = group.some((fact) => !fact.id.startsWith("bible-"));
      if (!hasChapter) return false;
      if (!isSingleValuedAttribute(group[0].attribute)) return false;
      const canonValues = new Set(
        group.filter((fact) => fact.visibility === "canon").map((fact) => normalizeValue(fact.value)),
      );
      return canonValues.size >= 2;
    });

    if (candidates.length === 0) {
      this.cache.conflicts = [];
      await this.save();
      await this.notify("OWA: no contradictions found.");
      this.emit();
      return;
    }

    const client = this.makeClient(this.settings.maxChars);
    if (!(await this.confirmCloud(
      "Check continuity",
      `Story Bible facts and quoted chapter passages will be sent to ${this.settings.model} at ${this.settings.host}.`,
      client,
    ))) return;

    this.begin("Checking continuity", candidates.length);
    const conflicts: Conflict[] = [];
    let errors = 0;

    try {
      for (let index = 0; index < candidates.length; index++) {
        if (this.cancelRequested) break;
        const group = candidates[index];
        const canonValues = [
          ...new Set(
            group
              .filter((fact) => fact.visibility === "canon")
              .map((fact) => fact.value.trim()),
          ),
        ];
        if (canonValues.length < 2) continue;

        const first = group[0];
        const attribute = first.attribute;
        const entity = first.entity;
        this.setWork({
          stage: "Checking continuity",
          current: index + 1,
          total: candidates.length,
          file: entity,
          message: `${entity} — ${attribute}`,
        });

        const section = getBibleSection(this.bibleContent, entity);
        const messages = buildVerdictMessages(
          entity,
          attribute,
          this.selectEvidence(group),
          section,
        );
        const promptLength = messages.reduce((sum, message) => sum + message.content.length, 0);
        const verdictClient = this.makeClient(promptLength);

        try {
          const response = await verdictClient.chat(messages, VERDICT_SCHEMA);
          const parsed = extractJson(response) as {
            verdict?: unknown;
            confidence?: unknown;
            explanation?: unknown;
          };
          const verdict = typeof parsed.verdict === "string" ? parsed.verdict.toLowerCase() : "insufficient";
          const confidence = clamp(
            typeof parsed.confidence === "number" ? parsed.confidence : 0,
            0,
            1,
          );
          if (verdict !== "contradiction" || confidence < this.settings.conflictConfidence) continue;

          const id = `c-${hashString(conflictKey(entity, attribute, canonValues))}`;
          if (this.cache.ignored.includes(id)) continue;
          if (conflicts.some((conflict) => conflict.id === id)) continue;

          conflicts.push({
            id,
            entity,
            attribute,
            values: canonValues,
            evidence: this.selectEvidence(group, 10),
            verdict,
            confidence,
            explanation:
              typeof parsed.explanation === "string" && parsed.explanation.trim()
                ? parsed.explanation.trim()
                : "The model found an unexplained contradiction.",
          });
        } catch (error) {
          errors++;
          console.error("OWA continuity check error", error);
        }
      }

      this.cache.conflicts = conflicts;
      this.setPanelFocus("continuity");
      await this.save();
      if (this.settings.autoOpenPanel) this.options.openPanel();

      if (this.cancelRequested) {
        await this.notify(`OWA: continuity check cancelled. ${conflicts.length} conflict${conflicts.length === 1 ? "" : "s"} found so far.`);
      } else {
        await this.notify(
          conflicts.length === 0
            ? "OWA: no contradictions found."
            : `OWA: ${conflicts.length} contradiction${conflicts.length === 1 ? "" : "s"} found.`,
        );
      }
      if (errors > 0) {
        console.error("OWA continuity check had errors", errors);
        await this.notify(`OWA: ${errors} comparison${errors === 1 ? "" : "s"} failed. See the developer console for details.`, 10000);
      }
    } finally {
      this.finishWork();
    }
  }

  private selectEvidence(group: Fact[], limit = 8): Fact[] {
    const bible = group.filter((fact) => fact.id.startsWith("bible-"));
    const chapters = group.filter((fact) => !fact.id.startsWith("bible-"));
    const selected: Fact[] = [];
    const seenFiles = new Set<string>();

    for (const fact of bible) {
      if (selected.length >= limit) break;
      if (!selected.includes(fact)) selected.push(fact);
    }
    for (const fact of chapters) {
      if (selected.length >= limit) break;
      const file = fact.sources[0]?.path ?? "";
      if (seenFiles.has(file)) continue;
      seenFiles.add(file);
      selected.push(fact);
    }
    for (const fact of group) {
      if (selected.length >= limit) break;
      if (!selected.includes(fact)) selected.push(fact);
    }
    return selected;
  }
}
